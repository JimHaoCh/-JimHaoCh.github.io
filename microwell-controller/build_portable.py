"""Reproducibly bundle the local editor into one offline HTML document."""
from html.parser import HTMLParser
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parent
OUTPUT = ROOT / "Microwell_Controller_v0.2.1.html"
SCRIPTS = ("i18n.js", "core.js", "archive.js", "flowmap.js", "templates.js", "prime.js", "calibration.js", "inventory.js", "liquids.js", "acceptance.js", "dashboard.js", "tubeprofiles.js", "tubing.js", "app.js")


class MarkupCheck(HTMLParser):
    def __init__(self):
        super().__init__()
        self.ids = set()
        self.scripts = 0

    def handle_starttag(self, tag, attrs):
        values = dict(attrs)
        if "id" in values:
            if values["id"] in self.ids:
                raise ValueError("Duplicate HTML ID: " + values["id"])
            self.ids.add(values["id"])
        if tag == "script":
            self.scripts += 1
            if values.get("src"):
                raise ValueError("Portable HTML still has external scripts")
        if tag == "link" and values.get("rel") == "stylesheet":
            raise ValueError("Portable HTML still has external styles")


def build():
    html = (ROOT / "web/index.html").read_text(encoding="utf-8")
    css = (ROOT / "web/style.css").read_text(encoding="utf-8")
    html, count = re.subn(r'<link\s+rel="stylesheet"\s+href="style\.css">', lambda _: "<style>\n" + css + "\n</style>", html)
    if count != 1:
        raise ValueError("Expected one stylesheet")
    scripts = []
    if tuple(re.findall(r'<script\s+src="([^"]+)"', html)) != SCRIPTS:
        raise ValueError("The offline and local editors must load the same scripts in the same order")
    for name in SCRIPTS:
        pattern = r'(?m)^[ \t]*<script\s+src="' + re.escape(name) + r'"\s+defer></script>'
        html, count = re.subn(pattern, "", html)
        if count != 1:
            raise ValueError("Expected one reference to " + name)
        source = (ROOT / "web" / name).read_text(encoding="utf-8")
        scripts.append("<script>\n" + source.replace("</script", "<\\/script") + "\n</script>")
    # Inline defer has no effect. Place scripts after the real body DOM.
    if html.count("</body>") != 1:
        raise ValueError("Invalid document body")
    html = html.replace("</body>", "\n".join(scripts) + "\n</body>")
    check = MarkupCheck()
    check.feed(html)
    check.close()
    if check.scripts != len(SCRIPTS):
        raise ValueError(f"Expected {len(SCRIPTS)} inline scripts")
    OUTPUT.write_text(html, encoding="utf-8")
    print(str(OUTPUT))
    return OUTPUT


if __name__ == "__main__":
    build()
