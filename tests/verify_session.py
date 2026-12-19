"""Open a session for the HTTP verification scripts."""

import getpass
import json
import os
from http.cookies import SimpleCookie
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def session_opener(base: str):
    address = urlsplit(base)
    if address.scheme != "https" and (address.scheme != "http" or address.hostname not in {"127.0.0.1", "localhost", "::1"}):
        raise ValueError("Use HTTPS or a local Kubernetes port-forward for verification")
    username = os.environ.get("SMOKE_USERNAME") or input("TrainCloud username: ")
    password = os.environ.get("SMOKE_PASSWORD") or getpass.getpass("TrainCloud password: ")
    opener = build_opener(NoRedirect())
    opener.addheaders = [("X-TrainCloud-Request", "1")]
    login = Request(base + "/api/auth/login", json.dumps({"username": username, "password": password}).encode(),
                    {"Content-Type": "application/json"})
    with opener.open(login, timeout=15) as response:
        cookie = SimpleCookie(response.headers["Set-Cookie"])
    opener.addheaders.append(("Cookie", f"traincloud_session={cookie['traincloud_session'].value}"))
    return opener
