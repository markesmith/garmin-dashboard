"""One-time helper: run on YOUR computer to log in to Garmin (MFA supported)
and print the two values to paste into GitHub secrets.

    pip install --upgrade garminconnect curl_cffi
    python scripts/get_tokens.py

Your password is only sent to Garmin; it is never stored or printed.
"""

import base64
import secrets
from getpass import getpass

from garminconnect import Garmin

email = input("Garmin email: ").strip()
password = getpass("Garmin password: ")

g = Garmin(email, password, prompt_mfa=lambda: input("MFA code (from email/app): ").strip())
g.login()
print(f"\nLogged in as {g.get_full_name()}.\n")

tokens = base64.b64encode(g.client.dumps().encode()).decode()

print("=" * 70)
print("Secret 1  -  name: GARMIN_TOKENS   value:\n")
print(tokens)
print("\n" + "=" * 70)
print("Secret 2  -  name: TOKEN_KEY   value:\n")
print(secrets.token_urlsafe(32))
print("=" * 70)
print("\nAdd both at: your repo > Settings > Secrets and variables > Actions > New repository secret")
