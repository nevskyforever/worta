"""Real, local CAPTCHA widget and backend with no external mail delivery."""
from sqlalchemy import select
from sqlalchemy.orm import Session

from backend.app.cloud.email import RecordingEmailSender
from backend.app.cloud.models import User
from test_cloud_auth import cloud_client, migrated_database
from test_cloud_registration import _publish_registration_documents, _set_policy, _token


def test_browser_registration_uses_local_worker_and_requires_email(cloud_client, browser_scenario):
    client, engine = cloud_client
    sender = client.app.state.email_sender
    assert isinstance(sender, RecordingEmailSender)
    _publish_registration_documents(client)
    _set_policy(engine, mode='open')
    browser_scenario('browser-registration-acceptance.mjs', client, timeout=100)
    assert len(sender.messages) == 1
    with Session(engine) as session:
        writer = session.scalar(select(User).where(User.username_normalized == 'browserwriter'))
        assert writer is not None and writer.status == 'pending' and not writer.email_verified
    verified = client.post('/api/v1/auth/email/verify', json={'token': _token(sender)})
    assert verified.status_code == 200 and verified.json()['account_status'] == 'active'
