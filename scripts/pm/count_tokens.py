"""Token count of a file via Anthropic's count_tokens endpoint.
The key is read from Bitwarden Secrets Manager inside this process and never printed.
Usage: python count_tokens.py <file>"""
import json, os, subprocess, sys, urllib.request

AI_KEYS_PROJECT = "c33be446-3dd6-40ba-8271-b44c011fbcaa"

def key():
    env = dict(os.environ)
    if not env.get("BWS_ACCESS_TOKEN"):
        env["BWS_ACCESS_TOKEN"] = open(os.path.expanduser("~/.bws_pc_token"), encoding="utf-8").read().strip()
    out = subprocess.run(["bws", "secret", "list", AI_KEYS_PROJECT, "--output", "json"],
                         capture_output=True, text=True, env=env)
    if out.returncode != 0:
        sys.exit("bws failed (no value shown): exit " + str(out.returncode))
    for s in json.loads(out.stdout):
        if s.get("key") == "ANTHROPIC_API_KEY_HERMES_HB":
            return s["value"]
    sys.exit("secret ANTHROPIC_API_KEY_HERMES_HB not found in AI Keys")

text = open(sys.argv[1], encoding="utf-8").read()
body = {"model": "claude-sonnet-5-5","messages": [{"role": "user", "content": text}]}
req = urllib.request.Request("https://api.anthropic.com/v1/messages/count_tokens", method="POST",
                             data=json.dumps(body).encode(),
                             headers={"x-api-key": key(), "anthropic-version": "2023-06-01", "content-type": "application/json"})
print(json.load(urllib.request.urlopen(req, timeout=30))["input_tokens"])
