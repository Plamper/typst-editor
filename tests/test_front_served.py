from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def test_sw_shell_entries_served(c):
    # B21 guard: every served shell file must resolve (a precache addAll rejects on 404).
    from backend import main as backend_main

    for name in ("", *sorted(backend_main.FRONT_FILES)):
        url = "/" + name
        assert c.get(url).status_code == 200, f"shell entry not served: {url}"
