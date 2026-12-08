from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException

from app.core import otp, ratelimit
from app.core.email_client import EmailError, send_email
from app.core.email_client import http_error as email_http_error
from app.core.supabase_client import get_supabase
from app.deps import get_current_user
from app.schemas import CollegeEmailVerifyConfirm, CollegeEmailVerifyRequest

router = APIRouter(prefix="/auth/verify-college-email", tags=["college-verification"])

OTP_TTL_SECONDS = 600


@router.post("/request")
def request_college_email_otp(
    body: CollegeEmailVerifyRequest, current_user: dict = Depends(get_current_user)
):
    if "@" not in body.college_email:
        raise HTTPException(status_code=422, detail="Invalid email address")
    domain = body.college_email.split("@", 1)[1].lower()

    supabase = get_supabase()
    college_result = supabase.table("colleges").select("id").eq("domain", domain).execute()
    if not college_result.data:
        raise HTTPException(status_code=422, detail="This email domain is not a recognized college")
    college_id = college_result.data[0]["id"]

    ratelimit.enforce(
        f"college_otp_rate:{current_user['id']}", 5, OTP_TTL_SECONDS,
        "Too many verification emails. Wait a few minutes and try again.",
    )

    code = otp.new_code()

    # Send before storing. The other way round, a failed send still
    # leaves a code the confirm endpoint would accept, so the student
    # waits for an email that is never coming while the server believes
    # verification is under way.
    try:
        send_email(
            to=body.college_email,
            subject="Festify college email verification",
            body=f"Your verification code is {code}. It expires in {OTP_TTL_SECONDS // 60} minutes.",
        )
    except EmailError as e:
        raise email_http_error(e)

    otp.store(
        f"college_otp:{current_user['id']}", code, OTP_TTL_SECONDS,
        payload={"college_id": college_id},
    )

    return {"message": "OTP sent", "expires_in_seconds": OTP_TTL_SECONDS, "resend_after_seconds": 30}


@router.post("/confirm")
def confirm_college_email_otp(
    body: CollegeEmailVerifyConfirm, current_user: dict = Depends(get_current_user)
):
    # Was `!=` with unlimited guesses, so anyone could claim any college
    # email by brute force. Now constant-time with five attempts per code.
    result = otp.verify(f"college_otp:{current_user['id']}", body.otp, OTP_TTL_SECONDS)
    if not result.ok:
        otp.raise_for(result)
    college_id = result.payload["college_id"]

    supabase = get_supabase()
    updated = (
        supabase.table("users")
        .update({"college_id": college_id, "college_verified_at": datetime.now(timezone.utc).isoformat()})
        .eq("id", current_user["id"])
        .execute()
    )

    return updated.data[0]
