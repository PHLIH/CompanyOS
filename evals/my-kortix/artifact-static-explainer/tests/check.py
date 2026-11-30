"""Grade persisted content, not the agent's promise. Timing is reported separately."""
import json
from timing import delivery_timings
import subprocess
from html.parser import HTMLParser
from pathlib import Path


def command(*args):
    return subprocess.run(["kortix", *args], capture_output=True, text=True,
                          timeout=30, check=True).stdout


class Page(HTMLParser):
    def __init__(self):
        super().__init__()
        self.tags = set()
        self.viewport = False
        self.content = []
        self.hidden = 0

    def handle_starttag(self, tag, attrs):
        self.tags.add(tag)
        if tag in ("style", "script"):
            self.hidden += 1
        if tag == "meta" and dict(attrs).get("name") == "viewport":
            self.viewport = True

    def handle_endtag(self, tag):
        if tag in ("style", "script"):
            self.hidden = max(0, self.hidden - 1)

    def handle_data(self, data):
        if not self.hidden:
            self.content.append(data)


def grade(page, private, delivered):
    parsed = Page()
    parsed.feed(page)
    text = " ".join(parsed.content).lower()
    return {
        "private": int(private),
        "delivered": int(delivered),
        "document": int({"html", "title", "body"} <= parsed.tags and parsed.viewport),
        "process": int(all(word in text for word in
                           ("parcel", "scan", "queue", "stream", "valid", "warehouse", "invalid", "review"))),
    }


def main():
    artifacts = json.loads(command("artifacts", "ls", "--json"))
    matches = [a for a in artifacts if a.get("title") == "Parcel event flow"]
    rewards = {key: 0 for key in ("private", "delivered", "document", "process")}
    response = Path("/logs/agent/response.md").read_text() if Path("/logs/agent/response.md").exists() else ""
    timings = {'available': False, 'reason': 'saved artifact unavailable'}
    if len(matches) == 1:
        artifact = matches[0]
        info = json.loads(command("artifacts", "info", artifact["artifact_id"], "--json"))
        page = command("artifacts", "cat", artifact["artifact_id"])
        Path("/logs/verifier/page.html").write_text(page)
        link = info.get("web_url", "")
        log_path = Path('/logs/agent/session-log.json')
        if log_path.exists():
            log = json.loads(log_path.read_text())
            timings = delivery_timings(log.get('messages', []), link) if not log.get('truncated') else {'available': False, 'reason': 'truncated transcript'}
        else:
            timings = {'available': False, 'reason': 'parent transcript unavailable'}
        rewards = grade(page, info.get("visibility") == "private", bool(link and link in response))
    Path('/logs/verifier/latency.json').write_text(json.dumps(timings, indent=2))
    rewards["reward"] = int(all(rewards.values()))
    Path("/logs/verifier/reward.json").write_text(json.dumps(rewards))
    print(json.dumps(rewards))


if __name__ == "__main__":
    main()
