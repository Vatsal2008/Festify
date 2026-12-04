from fastapi import Depends, HTTPException
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from jose import JWTError, jwt

from app.core.config import settings
from app.core.security import JWT_ALGORITHM
from app.core.supabase_client import get_supabase

bearer_scheme = HTTPBearer()
optional_bearer_scheme = HTTPBearer(auto_error=False)


def _attach_session(user: dict, payload: dict) -> dict:
    """Carry the token's super-admin session claim on the user dict.

    authz.has_super_admin_session compares it against Redis. Prefixed so
    it is never mistaken for a column; strip it before returning a user
    to a client (auth._with_profile does).
    """
    user["_sa"] = payload.get("sa")
    return user


def public_user(user: dict) -> dict:
    return {k: v for k, v in user.items() if not k.startswith("_")}


def decode_token(token: str) -> dict:
    return jwt.decode(token, settings.jwt_secret, algorithms=[JWT_ALGORITHM])


def get_token_claims(credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme)) -> dict:
    try:
        return decode_token(credentials.credentials)
    except JWTError:
        raise HTTPException(status_code=401, detail="Invalid or expired token")


def get_current_user_optional(
    credentials: HTTPAuthorizationCredentials | None = Depends(optional_bearer_scheme),
) -> dict | None:
    """Resolve the user if a valid token is present, otherwise None.

    Public browsing surfaces (event lists, event detail) must work for
    logged-out guests, but need the viewer's identity when present so
    per-user flags like is_hyped/is_wishlisted can be filled in. A bad or
    expired token is treated as logged-out here rather than as an error,
    so a stale token never breaks public pages.
    """
    if credentials is None:
        return None
    try:
        payload = decode_token(credentials.credentials)
    except JWTError:
        return None

    user_id = payload.get("sub")
    if not user_id:
        return None

    result = get_supabase().table("users").select("*").eq("id", user_id).execute()
    return _attach_session(result.data[0], payload) if result.data else None


def get_current_user(credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme)) -> dict:
    try:
        payload = decode_token(credentials.credentials)
    except JWTError:
        raise HTTPException(status_code=401, detail="Invalid or expired token")

    user_id = payload.get("sub")
    if not user_id:
        raise HTTPException(status_code=401, detail="Invalid token payload")

    supabase = get_supabase()
    result = supabase.table("users").select("*").eq("id", user_id).execute()
    if not result.data:
        raise HTTPException(status_code=401, detail="User not found")

    return _attach_session(result.data[0], payload)
