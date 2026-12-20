"""One-use, local ALTCHA checks for the single-process registration service."""
from __future__ import annotations

import secrets
import time
from binascii import Error as EncodingError
from threading import Lock

import altcha


class RegistrationCaptcha:
    # Each worker signs its own challenges. A restart invalidates outstanding
    # proofs. Multiple workers would require a shared atomic challenge store.
    lifetime = 300

    def __init__(self) -> None:
        self._secret = secrets.token_bytes(32)
        self._pending: dict[str, tuple[int, dict]] = {}
        self._lock = Lock()

    def issue(self) -> dict:
        now = int(time.time())
        expiry = now + self.lifetime
        challenge = altcha.create_challenge(
            algorithm='PBKDF2/SHA-256', cost=5000, expires_at=expiry, hmac_secret=self._secret,
        ).to_dict()
        with self._lock:
            # The separate issue throttle bounds this to 120 per minute.
            self._pending = {k: v for k, v in self._pending.items() if v[0] > now}
            self._pending[challenge['signature']] = (expiry, challenge)
        return challenge

    def consume(self, value: str | None) -> bool:
        if not value or len(value) > 4096 or not value.isascii():
            return False
        try:
            payload = altcha.Payload.from_base64(value)
            signature = payload.challenge.signature
            if not isinstance(signature, str):
                return False
            with self._lock:
                entry = self._pending.get(signature)
                if (entry is None or entry[0] <= time.time()
                        or entry[1] != payload.challenge.to_dict()):
                    return False
                # Claim exactly once, including under concurrent requests.
                del self._pending[signature]
            return altcha.verify_solution(payload, self._secret).verified
        except (EncodingError, ValueError, TypeError, KeyError, AttributeError, IndexError,
                OverflowError, RecursionError):
            return False
