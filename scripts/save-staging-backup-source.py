"""Custodian-only source sign-in for a separately authorized staging backup."""
import base64
import ctypes
import datetime as dt
import getpass
import json
import os
import re
import stat
import sys
import urllib.parse
import urllib.request
import warnings

PROJECT = "eqhuiejxacgjmgrbubgw"
ORIGIN = f"https://{PROJECT}.supabase.co"
ACCOUNT = b"teviq-supervised-backup"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def read_config(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as file:
        info = os.fstat(file.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError("Unsafe configuration file")
        raw = file.read(32769)
        if len(raw) > 32768:
            raise ValueError("Configuration is too large")
        return json.loads(raw)


def get_bearer(publishable_key, email, password):
    body = json.dumps({"email": email, "password": password}).encode()
    request = urllib.request.Request(
        ORIGIN + "/auth/v1/token?grant_type=password",
        data=body, headers={"apikey": publishable_key, "Content-Type": "application/json"},
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    with opener.open(request, timeout=15) as response:
        return json.loads(response.read(65536))["access_token"]


def source_record(config, database_host, deadline, database_password, bearer, now):
    day = now.date().isoformat()
    if config["date"] != day or config["sourceOrigin"] != ORIGIN:
        raise ValueError("Unexpected source")
    if not now < deadline <= now + dt.timedelta(minutes=90) or deadline.date() != now.date():
        raise ValueError("Unexpected access deadline")
    role = "teviq_backup_" + day.replace("-", "")
    if database_host == f"db.{PROJECT}.supabase.co":
        db_user = role
    elif re.fullmatch(r"[a-z0-9-]+\.pooler\.supabase\.com", database_host):
        db_user = f"{role}.{PROJECT}"
    else:
        raise ValueError("Unexpected database host")
    part = bearer.split(".")[1]
    claims = json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))
    issued, expires = claims["iat"], claims["exp"]
    if (claims["sub"] != config["storageSubject"] or claims["role"] != "authenticated"
            or claims["iss"] != ORIGIN + "/auth/v1" or type(issued) is not int or type(expires) is not int
            or not 0 < expires - issued <= 5400 or not issued <= now.timestamp() < expires
            or dt.datetime.fromtimestamp(expires, dt.timezone.utc).date() != now.date()):
        raise ValueError("Storage session falls outside the approved scope")
    quoted = urllib.parse.quote(database_password, safe="")
    return {
        "databaseUrl": f"postgresql://{db_user}:{quoted}@{database_host}:5432/postgres",
        "storageBearer": bearer,
        "issuedAt": int(now.timestamp()), "databaseExpiresAt": int(deadline.timestamp()),
        "storageExpiresAt": min(expires, int(deadline.timestamp())),
    }


def store_record(service, record):
    # Use Keychain directly. Neither a child-process argument nor stdout carries the value.
    keychain = ctypes.CDLL("/System/Library/Frameworks/Security.framework/Security")
    add = keychain.SecKeychainAddGenericPassword
    add.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_char_p, ctypes.c_uint32,
                    ctypes.c_char_p, ctypes.c_uint32, ctypes.c_char_p, ctypes.c_void_p]
    add.restype = ctypes.c_int32
    data = json.dumps(record).encode()
    if add(None, len(service), service, len(ACCOUNT), ACCOUNT, len(data), data, None) != 0:
        raise RuntimeError("Keychain declined the run entry")


def read_record(service):
    if sys.stdout.isatty() or not re.fullmatch(
        rb"teviq-staging-(backup-source|r2-lease-(reader|writer))-\d{4}-\d{2}-\d{2}", service
    ):
        raise ValueError("Read access requires a runner pipe and run-specific entry")
    framework = ctypes.CDLL("/System/Library/Frameworks/Security.framework/Security")
    find = framework.SecKeychainFindGenericPassword
    find.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_char_p, ctypes.c_uint32,
                     ctypes.c_char_p, ctypes.POINTER(ctypes.c_uint32),
                     ctypes.POINTER(ctypes.c_void_p), ctypes.c_void_p]
    find.restype = ctypes.c_int32
    free = framework.SecKeychainItemFreeContent
    free.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
    free.restype = ctypes.c_int32
    size, data = ctypes.c_uint32(), ctypes.c_void_p()
    status = find(None, len(service), service, len(ACCOUNT), ACCOUNT,
                  ctypes.byref(size), ctypes.byref(data), None)
    if status != 0 or not data:
        raise RuntimeError("Keychain declined read access")
    try:
        mode = os.fstat(sys.stdout.fileno()).st_mode
        if not 1 <= size.value <= 65536 or not (stat.S_ISFIFO(mode) or stat.S_ISSOCK(mode)):
            raise ValueError("Keychain output requires private child-process IPC")
        sys.stdout.buffer.write(ctypes.string_at(data, size.value))
    finally:
        free(None, data)


def main():
    if not sys.stdin.isatty() or not sys.stdout.isatty():
        raise ValueError("Requires an interactive custodian terminal")
    warnings.simplefilter("error", getpass.GetPassWarning)
    config_path, database_host, expiry = sys.argv[1:]
    config = read_config(config_path)
    deadline = dt.datetime.fromisoformat(expiry.replace("Z", "+00:00"))
    now = dt.datetime.now(dt.timezone.utc)
    if (deadline.utcoffset() != dt.timedelta(0) or not now < deadline <= now + dt.timedelta(minutes=90)
            or deadline.date() != now.date() or config["date"] != now.date().isoformat()
            or config["sourceOrigin"] != ORIGIN
            or not re.fullmatch(r"sb_publishable_[\w-]+", config["storagePublishableKey"])):
        raise ValueError("Unreviewed source or expiry")
    if input("Type STAGE to sign in the approved temporary Storage user: ") != "STAGE":
        return
    database_password = getpass.getpass("Temporary database password: ")
    email = getpass.getpass("Temporary Storage identity email: ")
    password = getpass.getpass("Temporary Storage password: ")
    bearer = get_bearer(config["storagePublishableKey"], email, password)
    record = source_record(config, database_host, deadline, database_password, bearer, now)
    service = f"teviq-staging-backup-source-{config['date']}".encode()
    store_record(service, record)
    print(f"Stored {service.decode()} in the local Keychain")


if __name__ == "__main__":
    try:
        if len(sys.argv) == 3 and sys.argv[1] == "--read-keychain":
            read_record(sys.argv[2].encode())
        else:
            main()
    except (Exception, KeyboardInterrupt):
        sys.exit("Source staging stopped. Reconcile or revoke any temporary Storage session before retrying.")
