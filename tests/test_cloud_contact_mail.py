from __future__ import annotations

import base64
import io
import re
import ssl
from concurrent.futures import ThreadPoolExecutor
from email import policy
from email.parser import BytesHeaderParser
from unittest.mock import Mock

import pytest
from sqlalchemy import select
from sqlalchemy.orm import Session

from backend.app.cloud import contact_mail, contact_state
from backend.app.cloud.models import AuthSession, User
from backend.app.cloud.tokens import utc_now
from test_cloud_admin import _admin, _headers
from test_cloud_auth import cloud_client, create_user, login, migrated_database


INBOX = '/api/v1/admin/contact/inbox'
DETAIL = INBOX + '/42?uidvalidity=99'
REPLY = INBOX + '/42/reply?uidvalidity=99'
STATE = INBOX + '/42/state?uidvalidity=99'
SOURCE = (b'From: =?utf-8?B?0JjQstCw0L0=?= <reader@example.com>\r\n'
          b'Subject: =?utf-8?B?0KLQtdC80LA=?=\r\nDate: Fri, 18 Dec 2026 10:00:00 +0400\r\n'
          b'Message-ID: <test-42@example.com>\r\n')


def test_contact_imap_protocol_uses_examine_peek_and_no_debug_transcript(monkeypatch, capsys):
    raw = SOURCE + b'\r\n'
    transcript = (b'* OK test\r\n* CAPABILITY IMAP4rev1\r\nA0 OK capabilities\r\nA1 OK login\r\n'
                  b'* 1 EXISTS\r\n* OK [UIDVALIDITY 99] valid\r\nA2 OK [READ-ONLY] selected\r\n'
                  b'* 1 FETCH (BODY[HEADER.FIELDS (DATE FROM SUBJECT)]<0> {'
                  + str(len(raw)).encode() + b'}\r\n' + raw
                  + b' UID 42 RFC822.SIZE 500)\r\nA3 OK done\r\n* BYE logout\r\nA4 OK logout\r\n')
    commands = []

    def fake_open(client, *args, **kwargs):
        client.file = io.BytesIO(transcript)
        client.sock = Mock()
        client.sock.sendall.side_effect = lambda command: commands.append(command.split()[1])

    monkeypatch.setattr(contact_mail.imaplib, 'Int2AP', lambda value: b'A')
    monkeypatch.setattr(contact_mail.imaplib, 'Debug', 5)
    monkeypatch.setattr(contact_mail._Mailbox, 'open', fake_open)
    with contact_mail._Mailbox('synthetic.invalid', ssl_context=ssl.create_default_context()) as client:
        client.login('contact@worta.ru', 'synthetic-mail-password')
        client.select('INBOX', readonly=True)
        assert client.response('UIDVALIDITY')[1] == [b'99']
        row, = contact_mail._headers(client, '1:1')
        assert row[0]['uid'] == '42' and row[0]['size'] == 500
        assert not getattr(client, '_cmd_log', {})
        assert b'UID FETCH 1:1' in client.sock.sendall.call_args.args[0]
        assert b'BODY.PEEK[' in client.sock.sendall.call_args.args[0]
    assert commands == [b'CAPABILITY', b'LOGIN', b'EXAMINE', b'UID', b'LOGOUT']
    assert not capsys.readouterr().err


class Mailbox:
    headers = SOURCE + b'Content-Type: text/plain; charset=utf-8\r\n\r\n'
    size = 1234

    def __init__(self):
        self.calls = []
        self.sections = {'TEXT': b'Private correspondence'}
        self.ids = set(range(1, 43))
        self.spam = set()

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return None

    def login(self, address, password):
        assert address == 'contact@worta.ru' and password == 'synthetic-mail-password'

    def select(self, name, readonly):
        assert name == 'INBOX' and readonly
        return 'OK', [b'42']

    def response(self, name):
        assert name == 'UIDVALIDITY'
        return name, [b'99']

    def row(self, uid, data):
        prefix = f'10 (UID {uid} RFC822.SIZE {self.size} BODY[HEADER]<0> {{{len(data)}}}'
        return [(prefix.encode(), data), b')']

    def fetch(self, sequence, request):
        self.calls.append((sequence, request))
        assert request == '(UID RFC822.SIZE BODY.PEEK[HEADER.FIELDS (DATE FROM SUBJECT)]<0.16384>)'
        return 'OK', [item for uid in sequence.split(',') for item in self.row(uid, self.headers)]

    def uid(self, command, uid, request):
        if command == 'SEARCH':
            assert uid is None
            selected = self.ids
            if request.startswith('UID '):
                selected = selected & {int(request.split()[1])}
            if 'OR ' in request:
                assert 'X-Spam-Flag "YES"' in request and 'SUBJECT "[SPAM]"' in request
                selected = selected & self.spam
            return 'OK', [' '.join(map(str, sorted(selected))).encode()]
        if '(DATE FROM SUBJECT)' in request:
            return self.fetch(uid, request)
        assert command == 'FETCH' and uid == '42' and 'BODY.PEEK[' in request
        self.calls.append((uid, request))
        if '[HEADER.FIELDS' in request:
            return 'OK', self.row(uid, self.headers)
        name, limit = re.search(r'BODY.PEEK\[(.*?)\]<0\.(\d+)>', request).groups()
        if name not in self.sections:
            return 'OK', [b'10 (UID 42 BODY[2.MIME] NIL)']
        return 'OK', self.row(uid, self.sections[name][:int(limit)])


@pytest.fixture
def mail(cloud_client, tmp_path, monkeypatch):
    client, engine = cloud_client
    reader = Mailbox()
    imap = Mock(return_value=reader)
    smtp = Mock()
    smtp.return_value.send_message.return_value = {}
    monkeypatch.setattr(contact_mail, '_Mailbox', imap)
    monkeypatch.setattr(contact_mail.smtplib, 'SMTP_SSL', smtp)
    password = tmp_path / 'credential'
    password.write_bytes(b'synthetic-mail-password\n')
    password.chmod(0o600)
    directory = tmp_path / 'attempts'
    directory.mkdir(mode=0o700)
    key = tmp_path / 'key'
    key.write_bytes(bytes(range(32)))
    key.chmod(0o600)
    monkeypatch.setenv('WORTA_CONTACT_KEY_FILE', str(key))
    monkeypatch.setenv('WORTA_CONTACT_PASSWORD_FILE', str(password))
    monkeypatch.setenv('WORTA_CONTACT_STATE_DIR', str(directory))
    _admin(engine, monkeypatch)
    return client, engine, _headers(client), imap, smtp


def test_contact_requires_owning_admin_session_before_mail_access(mail):
    client, engine, owner, imap, smtp = mail
    deputy = create_user(engine, username='Deputy', email='deputy@example.test')
    with Session(engine) as db, db.begin():
        account = db.get(User, deputy)
        account.role, account.admin_level, account.email_verified = 'admin', 3, True
    workspace = {'Authorization': 'Bearer ' + login(client, 'Admin').json()['access_token']}
    for headers in ({}, workspace, _headers(client, 'Deputy')):
        status = 403 if headers else 401
        assert client.get(INBOX, headers=headers).status_code == status
        assert client.get(DETAIL, headers=headers).status_code == status
        assert client.post(INBOX + '/42/state?uidvalidity=99', headers=headers,
                           json={'action': 'read'}).status_code == status
        payload = {'text': 'Private', 'confirmation': 'a' * 64}
        assert client.post(REPLY, headers=headers, json=payload).status_code == status
    with Session(engine) as db, db.begin():
        for row in db.scalars(select(AuthSession)):
            row.revoked_at = utc_now()
    assert client.get(INBOX, headers=owner).status_code == 401
    imap.assert_not_called()
    smtp.assert_not_called()


def test_contact_is_disabled_without_private_file_and_never_leaks_errors(mail, tmp_path, monkeypatch, caplog):
    client, _engine, auth, imap, smtp = mail
    bad = tmp_path / 'bad'
    bad.write_bytes(b'password')
    bad.chmod(0o640)
    link = tmp_path / 'link'
    link.symlink_to(tmp_path / 'credential')
    for path in ('', 'relative', bad, link, tmp_path, tmp_path / 'missing'):
        monkeypatch.setenv('WORTA_CONTACT_PASSWORD_FILE', str(path))
        response = client.get(INBOX, headers=auth)
        assert response.status_code == 503
        assert response.json()['detail']['code'] == 'contact_mail_unconfigured'
    imap.assert_not_called()
    monkeypatch.setenv('WORTA_CONTACT_PASSWORD_FILE', str(tmp_path / 'credential'))
    imap.side_effect = TimeoutError('synthetic-mail-password Private correspondence')
    response = client.get(INBOX, headers=auth)
    assert response.status_code == 502
    assert response.headers['cache-control'] == 'no-store'
    for secret in ('synthetic-mail-password', 'Private correspondence'):
        assert secret not in response.text + caplog.text
    smtp.assert_not_called()


def test_contact_pages_headers_and_fetches_only_plain_inline_part(mail):
    client, _, auth, imap, _smtp = mail
    reader = imap.return_value
    result = client.get(INBOX + '?limit=2&offset=2', headers=auth)
    assert result.status_code == 200 and result.headers['cache-control'] == 'no-store'
    assert reader.calls[0][0] == '40,39'
    assert [row['uid'] for row in result.json()['messages']] == ['40', '39']
    assert 'Private correspondence' not in result.text
    assert imap.call_args.args == ('imap.spaceweb.ru', 993)
    options = imap.call_args.kwargs
    assert options['timeout'] == 8 and options['ssl_context'].check_hostname
    assert options['ssl_context'].verify_mode == ssl.CERT_REQUIRED
    assert client.get(INBOX + '?offset=42', headers=auth).json()['messages'] == []
    assert client.get(INBOX + '?limit=31', headers=auth).status_code == 422
    assert client.get(INBOX + '/42?uidvalidity=98', headers=auth).status_code == 409
    assert client.get(INBOX + '/1:*?uidvalidity=99', headers=auth).status_code == 422
    reader.headers = SOURCE + b'Content-Type: multipart/mixed; boundary="test"\r\n\r\n'
    reader.sections = {
        '1.MIME': b'Content-Type: text/plain\r\nContent-Disposition: attachment; filename=x.txt\r\n\r\n',
        '1': b'secret attachment',
        '2.MIME': b'Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n',
        '2': base64.b64encode('Текст письма'.encode()),
    }
    detail = client.get(DETAIL, headers=auth)
    assert detail.status_code == 200 and detail.headers['cache-control'] == 'no-store'
    assert not any('PEEK[1]' in command for _, command in reader.calls)
    parsed = detail.json()
    assert parsed['sender'] == 'Иван <reader@example.com>' and parsed['subject'] == 'Тема'
    assert parsed['date'] == '2026-12-18T06:00:00+00:00'
    assert parsed['text'] == 'Текст письма' and not parsed['truncated']
    assert 'secret attachment' not in detail.text


def test_contact_html_is_text_and_output_is_bounded(mail, monkeypatch):
    client, _, auth, imap, _smtp = mail
    reader = imap.return_value
    monkeypatch.delenv('WORTA_CONTACT_STATE_DIR')
    reader.headers = SOURCE + b'Content-Type: text/html; charset=utf-8\r\n\r\n'
    reader.sections['TEXT'] = (b'<head><style>hidden</style></head><script>tracker()</script>'
                               b'<p><img src="https://tracking.example/">Visible</p>')
    result = client.get(DETAIL, headers=auth).json()
    assert result['text'] == 'Visible' and result['reply'] is None
    reader.sections['TEXT'] = b'Z' * 300000
    result = client.get(DETAIL, headers=auth).json()
    assert result['truncated'] and len(result['text']) == 65536
    reader.size = 33 * 1024 * 1024
    assert client.get(DETAIL, headers=auth).status_code == 413
    reader.size = 1234
    reader.headers = b'Subject: ' + b'A' * 16384
    assert client.get(DETAIL, headers=auth).status_code == 413


@pytest.mark.parametrize('bad', [
    b'Reply-To: someone-else@example.com\r\n',
    b'From: second@example.com\r\n',
    b'Reply-To: a@example.com, b@example.com\r\n',
    b'Subject: other\r\n',
    b'Auto-Submitted: auto-replied\r\n',
    b'Reply-To: =?utf-8?Q?bad=0D=0Abcc:?= <reader@example.com>\r\n',
])
def test_contact_rejects_ambiguous_or_injected_headers(bad):
    message = BytesHeaderParser(policy=policy.default).parsebytes(SOURCE + bad + b'\r\n')
    assert contact_mail._recipient(message) is None


def test_contact_reply_rechecks_original_rejects_headers_and_blocks_duplicate(mail, tmp_path):
    client, _, auth, imap, smtp = mail
    preview = client.get(DETAIL, headers=auth).json()['reply']
    assert preview['subject'] == 'Re: Тема' and preview['recipient'] == 'reader@example.com'
    payload = {'confirmation': preview['confirmation'], 'text': '  Ответ.\nВторая строка.  '}
    for extra in ('to', 'from', 'recipient', 'subject', 'cc', 'attachments'):
        assert client.post(REPLY, headers=auth, json={**payload, extra: 'attacker@example.com'}).status_code == 422
    assert client.post(REPLY, headers=auth, json={**payload, 'text': ' '}).status_code == 422
    assert client.post(REPLY, headers=auth, json={**payload, 'confirmation': '0' * 64}).status_code == 409
    imap.return_value.headers = SOURCE.replace(b'reader@', b'other@') + b'\r\n'
    assert client.post(REPLY, headers=auth, json=payload).status_code == 409
    smtp.assert_not_called()
    imap.return_value.headers = SOURCE + b'\r\n'
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: client.post(REPLY, headers=auth, json=payload), range(2)))
    assert sorted(row.status_code for row in results) == [200, 409]
    assert {row.status_code: row.json() for row in results} == {
        200: {'code': 'contact_mail_reply_accepted'}, 409: {'detail': {'code': 'contact_mail_reply_duplicate'}}}
    assert smtp.call_args.args == ('smtp.spaceweb.ru', 465)
    options = smtp.call_args.kwargs
    assert options['timeout'] == 8 and options['context'].check_hostname
    assert options['context'].verify_mode == ssl.CERT_REQUIRED
    sent = smtp.return_value.send_message
    sent.assert_called_once()
    assert sent.call_args.kwargs == {'from_addr': 'contact@worta.ru', 'to_addrs': ['reader@example.com']}
    outgoing = sent.call_args.args[0]
    assert outgoing.get_content_type() == 'text/plain'
    assert outgoing['Subject'] == preview['subject']
    assert outgoing['In-Reply-To'] == '<test-42@example.com>'
    assert outgoing.get_content() == payload['text'].strip() + '\n\n' + preview['signature'] + '\n'
    assert 'Private correspondence' not in str(outgoing)
    marker, = (tmp_path / 'attempts').glob('*.attempt')
    assert re.fullmatch(r'v99-u42-[a-f0-9]{64}\.attempt', marker.name) and not marker.read_bytes()
    for path in (tmp_path / 'attempts').iterdir():
        assert path.stat().st_mode & 0o777 == 0o600
        assert b'reader@' not in path.read_bytes() and 'Ответ'.encode() not in path.read_bytes()
    detail = client.get(DETAIL, headers=auth).json()
    assert detail['answered'] and not detail['copy_missing']
    assert detail['replies'][0]['text'] == outgoing.get_content().strip()
    assert client.get(INBOX + '?folder=answered', headers=auth).json()['total'] == 1


def test_contact_timeout_blocks_replay_and_does_not_log_message_or_secrets(mail, caplog):
    client, _, auth, _imap, smtp = mail
    preview = client.get(DETAIL, headers=auth).json()['reply']
    payload = {'confirmation': preview['confirmation'], 'text': 'Private answer'}
    smtp.return_value.send_message.side_effect = TimeoutError('Private answer synthetic-mail-password')
    result = client.post(REPLY, headers=auth, json=payload)
    assert result.status_code == 502 and result.json()['detail']['code'] == 'contact_mail_reply_uncertain'
    for phrase in ('Private answer', 'synthetic-mail-password', 'reader@example.com', preview['confirmation']):
        assert phrase not in result.text + caplog.text
    assert client.post(REPLY, headers=auth, json=payload).status_code == 409
    smtp.return_value.send_message.assert_called_once()


def test_contact_rechecks_session_after_smtp_login_before_submission(mail, tmp_path):
    client, engine, auth, _imap, smtp = mail
    preview = client.get(DETAIL, headers=auth).json()['reply']

    def revoke(*args):
        with Session(engine) as db, db.begin():
            for row in db.scalars(select(AuthSession)):
                row.revoked_at = utc_now()

    smtp.return_value.login.side_effect = revoke
    payload = {'confirmation': preview['confirmation'], 'text': 'Private answer'}
    assert client.post(REPLY, headers=auth, json=payload).status_code == 403
    smtp.return_value.send_message.assert_not_called()
    assert not list((tmp_path / 'attempts').iterdir())


def test_contact_folders_are_local_with_explicit_read_and_spam_override(mail, tmp_path):
    client, _, auth, imap, smtp = mail
    reader = imap.return_value
    reader.spam = {42}

    def page(name):
        return client.get(INBOX, headers=auth, params={'folder': name}).json()

    def move(action):
        response = client.post(STATE, headers=auth, json={'action': action})
        assert response.status_code == 200
        return response.json()

    assert page('inbox')['total'] == 41 and page('spam')['total'] == 1
    detail = client.get(DETAIL, headers=auth).json()
    assert detail['reply'] is None and not detail['read'] and detail['folder'] == 'spam'
    assert not list((tmp_path / 'attempts').iterdir())
    assert move('read') == dict(read=True, answered=False, folder='spam', can_manage=True)
    assert not page('read')['messages']
    assert move('restore')['folder'] == 'inbox'
    assert page('read')['messages'][0]['uid'] == '42'
    assert page('spam')['total'] == 0
    target = client.get(DETAIL, headers=auth).json()['reply']
    assert move('trash')['read'] and page('trash')['total'] == 1
    assert page('read')['total'] == 0
    assert client.post(REPLY, headers=auth, json={'text': 'stale',
                       'confirmation': target['confirmation']}).status_code == 409
    smtp.assert_not_called()
    reader.spam.clear()
    assert move('restore')['folder'] == 'inbox'
    assert move('spam')['folder'] == 'spam' and page('spam')['total'] == 1
    assert move('restore')['folder'] == 'inbox' and page('inbox')['total'] == 42
    assert client.post(STATE.replace('=99', '=98'), headers=auth, json={'action': 'trash'}).status_code == 409
    reader.ids.remove(42)
    assert client.post(STATE, headers=auth, json={'action': 'trash'}).status_code == 404
    assert not page('read')['messages']


def test_contact_rejects_wrong_keys_and_damaged_state_without_overwriting(mail, tmp_path):
    client, _, auth, _, smtp = mail
    assert client.post(STATE, headers=auth, json={'action': 'read'}).status_code == 200
    path = tmp_path / 'attempts' / 'v99-u42.state'
    saved = path.read_bytes()
    key = tmp_path / 'key'
    key.write_bytes(b'X' * 32)
    assert client.get(DETAIL, headers=auth).status_code == 503
    assert client.post(STATE, headers=auth, json={'action': 'trash'}).status_code == 503
    assert path.read_bytes() == saved
    key.write_bytes(bytes(range(32)))
    path.write_bytes(saved[:-1])
    assert client.post(STATE, headers=auth, json={'action': 'read'}).status_code == 503
    assert client.get(INBOX, headers=auth).status_code == 503
    assert path.read_bytes() == saved[:-1]
    smtp.assert_not_called()


def test_contact_copy_error_is_distinct_from_smtp_error_and_replay_stays_blocked(mail, monkeypatch):
    client, _, auth, _, smtp = mail
    smtp.return_value.close.side_effect = OSError('socket closed after SMTP acknowledgement')
    target = client.get(DETAIL, headers=auth).json()['reply']
    payload = {'text': 'One reply', 'confirmation': target['confirmation']}
    save = contact_state.ContactState._save

    def fail_copy(self, name, value):
        if name.endswith('.reply'):
            raise OSError('synthetic write failure')
        return save(self, name, value)

    monkeypatch.setattr(contact_state.ContactState, '_save', fail_copy)
    result = client.post(REPLY, headers=auth, json=payload)
    assert result.status_code == 200
    assert result.json() == {'code': 'contact_mail_reply_accepted_without_copy'}
    assert client.post(REPLY, headers=auth, json=payload).status_code == 409
    smtp.return_value.send_message.assert_called_once()
    detail = client.get(DETAIL, headers=auth).json()
    assert detail['answered'] and detail['copy_missing'] and detail['replies'] == []


def test_concurrent_labels_and_replies_remain_bound_to_original_uid(mail, tmp_path):
    client, _, auth, _, smtp = mail
    preview = client.get(DETAIL, headers=auth).json()['reply']

    def send(text):
        return client.post(REPLY, headers=auth, json={'text': text, 'confirmation': preview['confirmation']})

    with ThreadPoolExecutor(max_workers=3) as pool:
        sends = [pool.submit(send, text) for text in ('first body', 'second body')]
        mark = pool.submit(client.post, STATE, headers=auth, json={'action': 'read'})
        assert mark.result().status_code == 200
        assert all(result.result().json()['code'] == 'contact_mail_reply_accepted' for result in sends)
    assert smtp.return_value.send_message.call_count == 2
    detail = client.get(DETAIL, headers=auth).json()
    assert detail['read'] and detail['answered'] and not detail['copy_missing']
    assert {item['text'].splitlines()[0] for item in detail['replies']} == {'first body', 'second body'}
    one, two = (tmp_path / 'attempts').glob('*.reply')
    one.write_bytes(two.read_bytes())
    assert client.get(DETAIL, headers=auth).status_code == 503
