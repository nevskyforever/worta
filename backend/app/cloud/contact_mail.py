"""Owner-only text inbox. Keep incoming messages at the provider."""
from __future__ import annotations

import hmac
import imaplib
import os
import re
import smtplib
import ssl
from contextlib import contextmanager, suppress
from datetime import timezone
from email import policy
from email.errors import MessageError
from email.message import EmailMessage
from email.parser import BytesHeaderParser
from email.utils import formatdate, make_msgid, parsedate_to_datetime
from html.parser import HTMLParser
from typing import Literal

from email_validator import validate_email
from fastapi import APIRouter, Depends, HTTPException, Path, Query, Request
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy.orm import Session

from ..dependencies import AuthenticatedUser, get_cloud_session, get_current_admin
from .admin_access import require_access
from .contact_state import MAILBOX, contact_state, private_file


router = APIRouter(prefix='/contact/inbox', include_in_schema=False)
SIGNATURE = 'С уважением,\nкоманда worta'
TIMEOUT = 8
HEADER_LIMIT = 16384
MESSAGE_LIMIT = 32 * 1024 * 1024
BODY_LIMIT = 262144
TEXT_LIMIT = 65536
UID_PATTERN = r'^[1-9][0-9]{0,9}$'
_CONTROLS = re.compile(r'[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]')
_HEADERS = '(DATE FROM SUBJECT REPLY-TO MESSAGE-ID AUTO-SUBMITTED CONTENT-TYPE CONTENT-DISPOSITION CONTENT-TRANSFER-ENCODING)'


def _error(status: int, code: str) -> HTTPException:
    return HTTPException(status, detail={'code': 'contact_mail_' + code})


def _password() -> str:
    try:
        raw = private_file(os.environ.get('WORTA_CONTACT_PASSWORD_FILE', ''))
        password = raw.removesuffix(b'\n').removesuffix(b'\r').decode('ascii')
        if 0 < len(password) <= 1024 and not _CONTROLS.search(password):
            return password
    except (ValueError, OSError):
        raise _error(503, 'unconfigured') from None
    raise _error(503, 'unconfigured')


class _Mailbox(imaplib.IMAP4_SSL):
    """Bound even unexpected server literals and disable imaplib's debug transcript."""
    remaining = 2 * 1024 * 1024
    literal_limit = HEADER_LIMIT

    def _log(self, line):
        """Do not record IMAP commands or responses."""

    def _mesg(self, *args, **kwargs):
        """Do not emit debug messages, even when imaplib.Debug is set."""

    def read(self, size):
        if size > min(self.literal_limit, self.remaining):
            raise _error(413, 'too_large')
        self.remaining -= size
        return super().read(size)

    def readline(self):
        line = super().readline()
        self.remaining -= len(line)
        if self.remaining < 0:
            raise _error(413, 'too_large')
        return line


def _authorize(session: Session, admin: AuthenticatedUser) -> None:
    require_access(session, admin, owner_only=True)
    session.commit()  # Release the pooled connection before any mail network I/O.


@contextmanager
def _inbox(session: Session, admin: AuthenticatedUser, expected: str | None = None):
    _authorize(session, admin)
    password = _password()
    try:
        with _Mailbox('imap.spaceweb.ru', 993, ssl_context=ssl.create_default_context(),
                      timeout=TIMEOUT) as client:
            client.login(MAILBOX, password)
            status, counts = client.select('INBOX', readonly=True)
            if status != 'OK':
                raise _error(502, 'unavailable')
            validity = client.response('UIDVALIDITY')[1][0].decode('ascii')
            if not re.fullmatch(UID_PATTERN, validity) or int(validity) > 0xffffffff:
                raise _error(502, 'unavailable')
            if expected is not None and validity != expected:
                raise _error(409, 'changed')
            yield client, validity, int(counts[-1])
    except HTTPException:
        raise
    except Exception:
        # Network errors and parser exceptions may contain credentials, headers or message bytes.
        raise _error(502, 'unavailable') from None
    _authorize(session, admin)


def _literals(response, uid: str | None = None):
    status, rows = response
    if status != 'OK':
        raise _error(502, 'unavailable')
    for index, row in enumerate(rows):
        if not isinstance(row, tuple):
            continue
        prefix, data = row
        tail = rows[index + 1] if index + 1 < len(rows) else None
        meta = prefix + (tail if isinstance(tail, bytes) else b'')
        match = re.search(rb'\bUID ([1-9][0-9]{0,9})\b', meta, re.I)
        if not match or int(match[1]) > 0xffffffff:
            raise _error(502, 'unavailable')
        identity = match[1].decode('ascii')
        if uid is not None and identity != uid:
            raise _error(409, 'changed')
        yield identity, meta, data


def _display(headers: EmailMessage, name: str) -> str:
    try:
        return _CONTROLS.sub(' ', str(headers.get(name, '')))[:512]
    except (ValueError, MessageError):
        return ''


def _headers(client, sequence: str, *, uid: str | None = None):
    fields = _HEADERS if uid else '(DATE FROM SUBJECT)'
    request = f'(UID RFC822.SIZE BODY.PEEK[HEADER.FIELDS {fields}]<0.{HEADER_LIMIT}>)'
    response = client.uid('FETCH', sequence, request)
    for identity, meta, raw in _literals(response, uid):
        size = re.search(rb'\bRFC822\.SIZE ([0-9]{1,12})\b', meta, re.I)
        if not size:
            raise _error(502, 'unavailable')
        if uid and (len(raw) >= HEADER_LIMIT or int(size[1]) > MESSAGE_LIMIT):
            raise _error(413, 'too_large')
        headers = BytesHeaderParser(policy=policy.default).parsebytes(raw)
        try:
            date = parsedate_to_datetime(str(headers.get('Date', '')))
            timestamp = date.astimezone(timezone.utc).isoformat() if date.tzinfo else ''
        except (ValueError, TypeError, OverflowError):
            timestamp = ''
        sender = _display(headers, 'From')
        subject = _display(headers, 'Subject')
        yield dict(uid=identity, size=int(size[1]), date=timestamp, sender=sender, subject=subject), headers


class _PlainText(HTMLParser):
    def __init__(self):
        super().__init__()
        self.content = []
        self.hidden = 0

    def handle_starttag(self, tag, attrs):
        if tag in {'head', 'script', 'style', 'template'}:
            self.hidden += 1
        elif tag in {'p', 'div', 'br', 'li', 'tr'}:
            self.content.append('\n')

    def handle_endtag(self, tag):
        if tag in {'head', 'script', 'style', 'template'} and self.hidden:
            self.hidden -= 1

    def handle_data(self, data):
        if not self.hidden:
            self.content.append(data)


def _body(client, uid: str, headers: EmailMessage) -> tuple[str, bool]:
    # Inspect MIME headers without requesting attachment bytes or forwarding remote resources.
    remaining = 8

    def section(name: str, limit: int):
        client.literal_limit = limit
        response = client.uid('FETCH', uid, f'(UID BODY.PEEK[{name}]<0.{limit}>)')
        return next((raw for _, _, raw in _literals(response, uid)), None)

    def parts(part, path=''):
        nonlocal remaining
        if part.get_filename() is not None or part.get_content_disposition() not in (None, 'inline'):
            return
        if part.get_content_type() in ('text/plain', 'text/html'):
            yield part, path or 'TEXT'
        if part.get_content_maintype() == 'multipart':
            index = 1
            while remaining:
                remaining -= 1
                child = f'{path}.{index}' if path else str(index)
                raw = section(child + '.MIME', HEADER_LIMIT)
                if not raw:
                    break
                if len(raw) < HEADER_LIMIT:
                    yield from parts(BytesHeaderParser(policy=policy.default).parsebytes(raw), child)
                index += 1

    selected = None
    for part, name in parts(headers):
        if selected is None or part.get_content_type() == 'text/plain':
            selected = part, name
        if part.get_content_type() == 'text/plain':
            break
    if selected is None:
        return '', not remaining
    part, name = selected
    raw = section(name, BODY_LIMIT)
    if raw is None:
        raise _error(404, 'not_found')
    part.set_payload(raw)
    decoded = part.get_payload(decode=True) or b''
    try:
        body = decoded.decode(part.get_content_charset() or 'utf-8', errors='replace')
    except LookupError:
        body = decoded.decode('utf-8', errors='replace')
    if part.get_content_type() == 'text/html':
        parser = _PlainText()
        parser.feed(body)
        parser.close()
        body = ''.join(parser.content)
    body = body.replace('\r\n', '\n').replace('\r', '\n').replace('\x00', '').strip()
    return body[:TEXT_LIMIT], len(raw) >= BODY_LIMIT or len(body) > TEXT_LIMIT


_SPAM = ('OR HEADER X-Spam-Flag "YES" OR HEADER X-Spam-Status "Yes" '
         'OR HEADER X-Spam-Level "*****" SUBJECT "[SPAM]"')


def _search(client, criteria: str) -> set[str]:
    status, rows = client.uid('SEARCH', None, criteria)
    if status != 'OK' or len(rows) != 1 or not isinstance(rows[0], bytes):
        raise _error(502, 'unavailable')
    result = set(rows[0].decode('ascii').split())
    if len(result) > 50000 or any(not re.fullmatch(UID_PATTERN, item) or int(item) > 0xffffffff
                                  for item in result):
        raise _error(502, 'unavailable')
    return result


def _flags(local: dict, spam: bool, enabled: bool) -> dict:
    return dict(read=bool(local.get('read')), answered=bool(local.get('replies')),
                folder=local.get('folder', 'spam' if spam else 'inbox'), can_manage=enabled)


@router.get('')
def inbox(offset: int = Query(0, ge=0, le=0xffffffff), limit: int = Query(20, ge=1, le=30),
          folder: Literal['inbox', 'read', 'answered', 'spam', 'trash'] = 'inbox',
          admin: AuthenticatedUser = Depends(get_current_admin),
          session: Session = Depends(get_cloud_session)) -> dict:
    with _inbox(session, admin) as (client, validity, total):
        if total > 50000:
            raise _error(413, 'too_large')
        ids = _search(client, 'ALL') if total else set()
        spam = _search(client, _SPAM) if ids else set()
        with contact_state(validity) as state:
            labels = state.labels(ids) if state else {}
        visible = {}
        for uid in ids:
            flags = _flags(labels.get(uid, {}), uid in spam, state is not None)
            if folder in ('read', 'answered'):
                if flags['folder'] != 'inbox' or not flags[folder]:
                    continue
            elif folder != flags['folder']:
                continue
            visible[uid] = flags
        page = sorted(visible, key=int, reverse=True)[offset:offset + limit]
        rows = _headers(client, ','.join(page)) if page else []
        items = {row['uid']: row for row, _ in rows}
        if set(items) != set(page):
            raise _error(409, 'changed')
        return dict(uidvalidity=validity, total=len(visible),
                    messages=[{**items[uid], **visible[uid]} for uid in page])


def _digest(request: Request, *fields: str) -> str:
    key = request.app.state.runtime_config.require_auth_secret().encode()
    return hmac.digest(key, b'worta-contact-v1\0' + '\0'.join(fields).encode(), 'sha256').hex()


def _recipient(headers: EmailMessage) -> str | None:
    def address(field: str) -> str:
        header = headers[field]
        if (header.defects or len(header.addresses) != 1
                or any(group.display_name is not None for group in header.groups)):
            raise ValueError('Ambiguous address.')
        return validate_email(header.addresses[0].addr_spec, check_deliverability=False,
                              allow_smtputf8=False).ascii_email

    try:
        for field in ('From', 'Reply-To', 'Subject', 'Auto-Submitted', 'Message-ID'):
            values = headers.get_all(field, [])
            if len(values) > 1 or any(_CONTROLS.search(str(value)) for value in values):
                return None
        if not headers['From'] or str(headers.get('Auto-Submitted', 'no')).casefold() != 'no':
            return None
        sender = address('From')
        if sender.casefold() == MAILBOX or ('Reply-To' in headers and address('Reply-To') != sender):
            return None
    except (ValueError, MessageError):
        return None
    return sender


def _original(request: Request, admin: AuthenticatedUser, session: Session,
              uid: str, validity: str, *, preview: bool) -> tuple[dict, str]:
    if int(uid) > 0xffffffff:
        raise _error(422, 'invalid_uid')
    with _inbox(session, admin, validity) as (client, _, _total):
        rows = list(_headers(client, uid, uid=uid))
        if not rows:
            raise _error(404, 'not_found')
        if len(rows) != 1:
            raise _error(409, 'changed')
        result, headers = rows[0]
        if preview:
            result['text'], result['truncated'] = _body(client, uid, headers)
        recipient = _recipient(headers)
        reference = _display(headers, 'Message-ID')
        if not re.fullmatch(r'<[a-zA-Z0-9._+-]{1,160}@[a-zA-Z0-9.-]{1,160}>', reference):
            reference = ''
        result['reply'] = None
        spam = uid in _search(client, f'UID {uid} {_SPAM}')
        with contact_state(validity) as state:
            local = state.get(uid) if state else {'replies': []}
            result.update(_flags(local, spam, state is not None))
            copies = state.copies(uid, local) if state else []
            if preview:
                result.update(replies=copies, copy_missing=len(copies) != len(local['replies']))
        if recipient and result['can_manage'] and result['folder'] == 'inbox':
            subject = result['subject'].strip()[:250]
            if not subject.lower().startswith('re:'):
                subject = 'Re: ' + (subject or 'worta')
            proof = _digest(request, 'preview', str(admin.session.id), validity, uid,
                            recipient, subject, reference, SIGNATURE)
            result['reply'] = dict(recipient=recipient, subject=subject,
                                   signature=SIGNATURE, confirmation=proof)
        return result, reference


@router.get('/{uid}')
def message(request: Request, uid: str = Path(pattern=UID_PATTERN),
            uidvalidity: str = Query(pattern=UID_PATTERN),
            admin: AuthenticatedUser = Depends(get_current_admin),
            session: Session = Depends(get_cloud_session)) -> dict:
    return _original(request, admin, session, uid, uidvalidity, preview=True)[0]


class ContactChange(BaseModel):
    model_config = ConfigDict(extra='forbid')
    action: Literal['read', 'spam', 'trash', 'restore']


@router.post('/{uid}/state')
def change(payload: ContactChange, uid: str = Path(pattern=UID_PATTERN),
           uidvalidity: str = Query(pattern=UID_PATTERN),
           admin: AuthenticatedUser = Depends(get_current_admin),
           session: Session = Depends(get_cloud_session)) -> dict:
    if int(uid) > 0xffffffff:
        raise _error(422, 'invalid_uid')
    with _inbox(session, admin, uidvalidity) as (client, _, _total):
        if uid not in _search(client, f'UID {uid}'):
            raise _error(404, 'not_found')
        spam = uid in _search(client, f'UID {uid} {_SPAM}')
    with contact_state(uidvalidity, write=True) as state:
        return _flags(state.change(uid, payload.action), spam, True)


class ContactReply(BaseModel):
    model_config = ConfigDict(extra='forbid')
    text: str = Field(min_length=1, max_length=10000)
    confirmation: str = Field(pattern=r'^[a-f0-9]{64}$')

    @field_validator('text')
    @classmethod
    def plain_text(cls, value: str) -> str:
        value = value.replace('\r\n', '\n').replace('\r', '\n').strip()
        if not value or _CONTROLS.search(value.replace('\n', '').replace('\t', '')):
            raise ValueError('Invalid reply text.')
        return value


@router.post('/{uid}/reply')
def reply(request: Request, payload: ContactReply, uid: str = Path(pattern=UID_PATTERN),
          uidvalidity: str = Query(pattern=UID_PATTERN),
          admin: AuthenticatedUser = Depends(get_current_admin),
          session: Session = Depends(get_cloud_session)) -> dict:
    original, reference = _original(request, admin, session, uid, uidvalidity, preview=False)
    target = original['reply']
    if not target or not hmac.compare_digest(target['confirmation'], payload.confirmation):
        raise _error(409, 'changed')
    email = EmailMessage()
    email['From'] = MAILBOX
    email['To'] = target['recipient']
    email['Subject'] = target['subject']
    email['Date'] = formatdate(usegmt=True)
    email['Message-ID'] = make_msgid(domain='worta.ru')
    if reference:
        email['In-Reply-To'] = reference
    email.set_content(payload.text + '\n\n' + SIGNATURE, cte='quoted-printable')
    marker = _digest(request, 'attempt', uidvalidity, uid, payload.text)
    reserved = False
    try:
        password = _password()
        smtp = smtplib.SMTP_SSL('smtp.spaceweb.ru', 465, timeout=TIMEOUT,
                                context=ssl.create_default_context())
        try:
            smtp.login(MAILBOX, password)
            _authorize(session, admin)
            with contact_state(uidvalidity, write=True) as state:
                state.reserve(uid, marker)
            reserved = True
            if smtp.send_message(email, from_addr=MAILBOX, to_addrs=[target['recipient']]):
                raise _error(502, 'reply_uncertain')
        finally:
            # A socket close error cannot undo a positive SMTP acknowledgement.
            with suppress(OSError, smtplib.SMTPException):
                smtp.close()
    except HTTPException:
        raise
    except Exception:
        raise _error(502, 'reply_uncertain' if reserved else 'unavailable') from None
    try:
        with contact_state(uidvalidity, write=True) as state:
            state.record(uid, marker, payload.text + '\n\n' + SIGNATURE)
    except Exception:
        return {'code': 'contact_mail_reply_accepted_without_copy'}
    return {'code': 'contact_mail_reply_accepted'}
