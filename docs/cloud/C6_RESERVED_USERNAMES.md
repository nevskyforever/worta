# C6 — Reserved Usernames

C6 adds a PostgreSQL-backed public-registration policy namespace. A reservation is metadata, not a `User`: `reserved_usernames` stores only the canonical `username_normalized` primary key and `created_at`. It has no user ID, role, password, email, or account state, so reservations do not affect user counts, C4 `max_users`, account lists, authentication, or C5 cloud-resource limits.

Migration `c6_reserved_usernames` seeds exactly these normalized names: `admin`, `administrator`, `root`, `system`, `support`, `security`, `staff`, `moderator`, `official`, `api`, `www`, `nfprogress`, `wow`, and `worta`. `worta` is the current product/domain name; `wow` and `nfprogress` remain reserved historic or technical names.

Public registration and invitations reject a username that contains any reserved name anywhere after `value.strip().casefold()`. For example, reserving `admin` blocks `Admin`, `admin2`, `myADMIN` and `my-Admin-2`. The match is literal, including punctuation such as `%` and `_`. The same rule applies to seeded names and names added in the admin panel.

For public `POST /api/v1/auth/register`, the service checks reservations after the registration policy, mail availability and password validation. It checks again inside the creation transaction after hashing. A match returns `409 username_reserved` before the [duplicate account checks](C4_REGISTRATION_CONTROLS.md). A rejected request creates no user, verification token, session or registration email.

Reservations only apply to new username choices. Existing accounts keep their logins, and trusted internal account creation is unchanged.

Only a valid invitation allows checking a proposed username before submission. [Reservation management](C7_ADMIN_PANEL.md) requires administrative access.
