import json
import os
import shutil
import sqlite3
import sys
import tempfile
import xml.etree.ElementTree as ET


def friendly_app(primary_id: str):
    pid = (primary_id or "").lower()
    if "whatsapp" in pid:
        return ("WhatsApp", "whatsapp")
    if "outlook" in pid or "windowscommunicationsapps" in pid or "thunderbird" in pid or "mail" in pid:
        return ("E-mail", "mail")
    if "telegram" in pid:
        return ("Telegram", "telegram")
    if "discord" in pid:
        return ("Discord", "discord")
    if "teams" in pid:
        return ("Teams", "teams")
    if "slack" in pid:
        return ("Slack", "slack")
    if "chrome" in pid:
        return ("Chrome", "browser")
    if "edge" in pid:
        return ("Edge", "browser")
    if "firefox" in pid:
        return ("Firefox", "browser")
    if "spotify" in pid:
        return ("Spotify", "music")
    clean = (primary_id or "App").split("!")[0].split("_")[0]
    parts = [p for p in clean.split(".") if p and not p.isdigit()]
    return (parts[-1] if parts else "Sistema", "app")


def parse_toast_xml(payload):
    if not payload:
        return ("", "")
    text = payload.decode("utf-8", errors="ignore") if isinstance(payload, (bytes, bytearray)) else str(payload)
    try:
        root = ET.fromstring(text)
        texts = []
        for elem in root.iter():
            tag = elem.tag.split("}")[-1].lower()
            if tag == "text" and elem.text:
                val = elem.text.strip()
                if val:
                    texts.append(val)
        if not texts:
            return ("", "")
        title = texts[0]
        body = " — ".join(texts[1:3]) if len(texts) > 1 else ""
        return (title, body)
    except Exception:
        return ("", "")


def main():
    since_id = int(sys.argv[1]) if len(sys.argv) > 1 and sys.argv[1].isdigit() else 0
    limit = int(sys.argv[2]) if len(sys.argv) > 2 and sys.argv[2].isdigit() else 15

    db_dir = os.path.expandvars(r"%LOCALAPPDATA%\Microsoft\Windows\Notifications")
    db_path = os.path.join(db_dir, "wpndatabase.db")
    if not os.path.exists(db_path):
        print(json.dumps({"ok": False, "items": [], "error": "wpndatabase.db not found"}))
        return

    tmp_dir = tempfile.mkdtemp(prefix="tiggo_wpn_")
    try:
        for suffix in ("", "-wal", "-shm"):
            src = db_path + suffix
            if os.path.exists(src):
                try:
                    shutil.copy2(src, os.path.join(tmp_dir, "wpndatabase.db" + suffix))
                except Exception:
                    pass

        tmp_db = os.path.join(tmp_dir, "wpndatabase.db")
        conn = sqlite3.connect(f"file:{tmp_db}?mode=ro", uri=True)
        cur = conn.cursor()
        rows = cur.execute(
            """
            SELECT n.Id, h.PrimaryId, n.ArrivalTime, n.Payload
            FROM Notification n
            JOIN NotificationHandler h ON n.HandlerId = h.RecordId
            WHERE n.Type = 'toast' AND n.Id > ?
            ORDER BY n.Id DESC
            LIMIT ?
            """,
            (since_id, limit),
        ).fetchall()
        conn.close()

        items = []
        for nid, primary_id, arrival_time, payload in rows:
            title, body = parse_toast_xml(payload)
            if not title and not body:
                continue
            app_name, category = friendly_app(primary_id)
            # Detect WhatsApp Web / Gmail inside Chrome/Edge toast text
            low_all = f"{title} {body}".lower()
            if category == "browser":
                if "whatsapp" in low_all:
                    app_name, category = ("WhatsApp Web", "whatsapp")
                elif "gmail" in low_all or "outlook" in low_all or "@" in title:
                    app_name, category = ("E-mail Web", "mail")
            items.append(
                {
                    "id": int(nid),
                    "app": app_name,
                    "category": category,
                    "primaryId": primary_id or "",
                    "title": title[:120],
                    "body": body[:240],
                    "arrivalTime": int(arrival_time or 0),
                }
            )

        items.reverse()
        print(json.dumps({"ok": True, "items": items}, ensure_ascii=False))
    except Exception as exc:
        print(json.dumps({"ok": False, "items": [], "error": str(exc)}))
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
