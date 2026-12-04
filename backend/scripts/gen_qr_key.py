"""Print a new Ed25519 key for signing ticket QR codes.

    python scripts/gen_qr_key.py k2

Put the two QR_SIGNING_* lines in the backend environment (Render), never
in a file in the repo. When rotating, append the OLD key's public line to
QR_VERIFY_PUBLIC_KEYS first, so QRs already on screens keep verifying.
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.core.qr_signing import generate_keypair  # noqa: E402

kid = sys.argv[1] if len(sys.argv) > 1 else "k1"
seed, public = generate_keypair()
print(f"QR_SIGNING_KEY_ID={kid}")
print(f"QR_SIGNING_PRIVATE_KEY={seed}")
print(f"# public key, for QR_VERIFY_PUBLIC_KEYS after this key is retired: {kid}:{public}")
