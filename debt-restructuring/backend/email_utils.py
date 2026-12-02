import re

EMAIL_RE = re.compile(r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)+")


def emails_of(value) -> list:
    """All addresses in a free-text field ('a@x.gr | b@y.gr', 'a@x.gr, b@y.gr', 'Name <a@x.gr>' …), lower-cased."""
    return [m.lower() for m in EMAIL_RE.findall(str(value or ""))]


def first_email(value) -> str:
    """The first valid address of a free-text field, or '' — used so a field holding several
    addresses can never produce an invalid To header."""
    found = emails_of(value)
    return found[0] if found else ""
