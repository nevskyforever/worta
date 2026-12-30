import os
import ssl
import stat
from unittest.mock import MagicMock, Mock

import pytest

from scripts.maintenance import worta_mail_password as mail


OLD = 'previous-test-secret'
NEW = 'test-secret-$!"'


@pytest.fixture(autouse=True)
def private_output(capsys):
    yield
    out, err = capsys.readouterr()
    assert OLD not in out + err
    assert NEW not in out + err


@pytest.fixture
def mailbox(tmp_path, monkeypatch):
    path = tmp_path / 'password'
    path.write_bytes(OLD.encode() + b'\n')
    path.chmod(0o400)
    monkeypatch.setattr(mail, 'target', lambda: (path, path.stat()))
    monkeypatch.setattr(mail.sys.stdin, 'isatty', lambda: True)
    monkeypatch.setattr(mail.getpass, 'getpass', Mock(return_value=NEW))
    monkeypatch.setattr(mail, 'verify', Mock(return_value=True))
    yield path
    assert list(tmp_path.iterdir()) == [path]


def test_verified_update_replaces_file_privately(mailbox):
    before = mailbox.stat()
    assert mail.main([]) == 0
    mail.verify.assert_called_once_with(NEW.encode())
    assert mailbox.read_bytes() == NEW.encode() + b'\n'
    after = mailbox.stat()
    assert not os.path.samestat(before, after)
    assert stat.S_IMODE(after.st_mode) == 0o400
    assert (after.st_uid, after.st_gid) == (before.st_uid, before.st_gid)


@pytest.mark.parametrize('accepted', [True, False])
def test_check_uses_saved_password_without_prompt_or_write(mailbox, accepted):
    before = mailbox.stat()
    mail.verify.return_value = accepted
    assert (mail.main(['--check']) == 0) is accepted
    mail.getpass.getpass.assert_not_called()
    mail.verify.assert_called_once_with(OLD.encode())
    assert os.path.samestat(before, mailbox.stat())
    assert mailbox.read_bytes() == OLD.encode() + b'\n'


@pytest.mark.parametrize('failure', [False, OSError(NEW)])
def test_rejection_and_network_error_preserve_password(mailbox, failure):
    before = mailbox.stat()
    mail.verify.side_effect = [failure]
    assert mail.main([]) != 0
    mail.verify.assert_called_once_with(NEW.encode())
    assert os.path.samestat(before, mailbox.stat())
    assert mailbox.read_bytes() == OLD.encode() + b'\n'


@pytest.mark.parametrize('args, tty', [([NEW], True), (['--update'], True), ([], False)])
def test_no_password_in_arguments_or_pipe(mailbox, monkeypatch, args, tty):
    monkeypatch.setattr(mail.sys.stdin, 'isatty', lambda: tty)
    assert mail.main(args) != 0
    mail.getpass.getpass.assert_not_called()
    mail.verify.assert_not_called()
    assert mailbox.read_bytes() == OLD.encode() + b'\n'


@pytest.mark.parametrize('value', ['', EOFError(), mail.getpass.GetPassWarning(NEW), 'a\nb', 'x' * 1025])
def test_cancel_or_invalid_input_stops_before_login(mailbox, value):
    mail.getpass.getpass.side_effect = [value]
    assert mail.main([]) != 0
    mail.verify.assert_not_called()
    assert mailbox.read_bytes() == OLD.encode() + b'\n'


def test_concurrent_replacement_is_not_overwritten(mailbox):
    def replace_during_login(password):
        other = mailbox.with_name('replacement')
        other.write_bytes(b'concurrent\n')
        other.chmod(0o400)
        other.replace(mailbox)
        return True

    mail.verify.side_effect = replace_during_login
    assert mail.main([]) != 0
    assert mailbox.read_bytes() == b'concurrent\n'


@pytest.mark.parametrize('login, status', [('OK', 'OK'), ('OK', 'NO'), ('NO', 'OK')])
def test_imap_checks_server_identity_and_opens_inbox_read_only(monkeypatch, login, status):
    connect = MagicMock()
    client = connect.return_value.__enter__.return_value
    client.login.return_value = (login, [])
    client.select.return_value = (status, [b'0'])
    monkeypatch.setattr(mail.imaplib, 'IMAP4_SSL', connect)
    assert mail.verify(NEW.encode()) is (login == status == 'OK')
    assert connect.call_args.args == ('imap.spaceweb.ru', 993)
    context = connect.call_args.kwargs['ssl_context']
    assert context.check_hostname and context.verify_mode == ssl.CERT_REQUIRED
    assert connect.call_args.kwargs['timeout'] > 0
    client.login.assert_called_once_with('contact@worta.ru', NEW)
    if login == 'OK':
        client.select.assert_called_once_with('INBOX', readonly=True)
    else:
        client.select.assert_not_called()
