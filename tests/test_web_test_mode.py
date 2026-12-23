"""Browser regression tests for category tests. Requires Python Playwright and Chrome."""

import functools
import http.server
import json
import os
import shutil
import socket
import threading
import unittest
from pathlib import Path

from playwright.sync_api import sync_playwright


ROOT = Path(__file__).resolve().parents[1]
WORDS = {
    "categories": {"Dieren/woorden.": ["kat", "hond", "vis", "Kat"], "Eén": ["zon"], "Leeg": []},
    "audio": {},
}


def launch_browser(playwright):
    engine = os.environ.get("TEST_BROWSER", "chromium")
    if engine != "chromium":
        return getattr(playwright, engine).launch(headless=True)
    chrome = os.environ.get("CHROME_PATH") or shutil.which("google-chrome") or shutil.which("chromium")
    mac_chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    if not chrome and Path(mac_chrome).exists():
        chrome = mac_chrome
    return playwright.chromium.launch(executable_path=chrome, headless=True)


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


class TestModeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        handler = functools.partial(QuietHandler, directory=str(ROOT))
        cls.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.playwright = sync_playwright().start()
        cls.browser = launch_browser(cls.playwright)
        cls.url = f"http://127.0.0.1:{cls.server.server_port}/"

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.playwright.stop()
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join()

    def setUp(self):
        self.context = self.browser.new_context(service_workers="block")
        self.context.route("**/data.json", lambda route: route.fulfill(json=WORDS))
        self.page = self.context.new_page()
        self.page.goto(self.url)
        self.page.locator("#category").wait_for()

    def tearDown(self):
        self.context.close()

    def choose(self, category):
        self.page.locator("#category").select_option(label=f"{category} ({len(WORDS['categories'][category])} woorden)")

    def answer(self, text):
        self.page.locator("#entry").fill(text)
        self.page.locator("#btn-action").click()

    def start_test(self):
        self.page.locator("#btn-start-test").click()
        self.page.locator("#btn-confirm-test").click()

    def test_explicit_category_selection_controls_words_and_score(self):
        self.page.locator("#btn-start-test").click()
        self.assertEqual(self.page.locator("#test-category").input_value(), "")
        self.assertTrue(self.page.locator("#btn-confirm-test").is_disabled())
        self.assertEqual(
            self.page.locator("#test-category option").all_text_contents(),
            ["Kies een categorie", "Dieren/woorden. (3 woorden)", "Eén (1 woord)", "Leeg (0 woorden)"],
        )
        self.page.locator("#test-category").select_option(value="Dieren/woorden.")
        self.assertIn("3 woorden", self.page.locator("#test-count").inner_text())
        self.page.locator("#test-category").select_option(value="Eén")
        self.assertIn("1 woord", self.page.locator("#test-count").inner_text())
        self.page.locator("#btn-confirm-test").click()
        self.assertEqual(self.page.evaluate("state.cat"), "Eén")
        self.assertEqual(self.page.evaluate("state.words.map(w => w.word)"), ["zon"])
        self.answer("zon")
        self.page.locator("#btn-action").click()
        self.assertEqual(self.page.locator("#result-score").inner_text(), "1 / 1 goed (100%)")
        self.assertEqual(self.page.locator("#result-category").inner_text(), "📝 Categorie: Eén")
        self.page.locator("#btn-home").click()
        self.assertEqual(self.page.locator("#category").input_value(), "Eén")
        self.page.locator("#btn-start-test").click()
        self.page.locator("#test-category").select_option(value="Dieren/woorden.")
        self.page.locator("#btn-confirm-test").click()
        self.assertEqual(set(self.page.evaluate("state.words.map(w => w.word)")), {"kat", "hond", "vis"})
        for index in range(3):
            self.answer(self.page.evaluate("current().word"))
            self.page.locator("#btn-action").click()
        self.assertEqual(self.page.locator("#result-score").inner_text(), "3 / 3 goed (100%)")

    def test_test_and_practice_resume_independently_and_score(self):
        self.page.set_viewport_size({"width": 375, "height": 667})
        self.choose("Dieren/woorden.")
        self.page.locator("#btn-start").click()
        self.answer("fout")
        self.page.locator("#btn-stop").click()

        self.page.locator("#btn-star").click()
        self.start_test()
        self.assertIn("van de 3", self.page.locator("#prog-text").inner_text())
        self.assertTrue(self.page.locator("#btn-prev").is_hidden())
        self.assertTrue(self.page.locator("#btn-skip").is_hidden())
        self.assertEqual(self.page.locator("#score").inner_text(), "")
        first = self.page.evaluate("current().word")
        self.answer("fout")
        self.page.reload()
        self.page.locator("#btn-resume-test").click()
        self.assertNotEqual(first, self.page.evaluate("current().word"))
        for index in range(2):
            self.answer(self.page.evaluate("current().word"))
            if index == 0:
                self.page.locator("#btn-action").click()

        self.page.reload()
        self.page.locator("#btn-resume-test").click()
        self.assertEqual(self.page.locator("#result-score").inner_text(), "2 / 3 goed (67%)")
        self.assertEqual(self.page.locator("#result-category").inner_text(), "📝 Categorie: Dieren/woorden.")
        self.assertTrue(self.page.locator("#result-category").is_visible())
        category_box = self.page.locator("#result-category").bounding_box()
        score_box = self.page.locator("#result-score").bounding_box()
        self.assertGreaterEqual(category_box["x"], 0)
        self.assertLessEqual(category_box["x"] + category_box["width"], 375)
        self.assertLessEqual(category_box["y"] + category_box["height"], score_box["y"])
        self.assertLessEqual(score_box["y"] + score_box["height"], 667)
        self.assertIn(first, self.page.locator("#wrong-list").inner_text())
        self.page.locator("#btn-home").click()
        self.assertTrue(self.page.locator("#btn-resume").is_visible())
        self.assertTrue(self.page.locator("#btn-resume-test").is_hidden())
        self.assertFalse(self.page.evaluate("isDone('Dieren/woorden.')"))
        self.assertTrue(self.page.evaluate("(word) => state.stars.has(word)", first))
        self.page.locator("#btn-resume").click()
        self.assertEqual(self.page.evaluate("state.activity"), "practice")
        self.assertTrue(self.page.evaluate("state.track"))

    def test_practice_repeats_wrong_answer_and_star_round_does_not_finish_category(self):
        self.choose("Eén")
        self.page.locator("#btn-start").click()
        self.answer("fout")
        self.assertIn("nog een keer", self.page.locator("#feedback").inner_text())
        self.page.locator("#btn-action").click()
        self.assertEqual(self.page.evaluate("current().word"), "zon")
        self.answer("zon")
        self.page.locator("#btn-action").click()
        self.assertIn("0 van de 1", self.page.locator("#result-score").inner_text())
        self.assertTrue(self.page.locator("#result-category").is_hidden())
        self.page.locator("#btn-home").click()
        self.assertTrue(self.page.evaluate("isDone('Eén')"))
        self.page.locator("#btn-undone").click()
        self.page.locator("#btn-star").click()
        self.page.locator("#btn-start").click()
        self.answer("zon")
        self.page.locator("#btn-action").click()
        self.assertFalse(self.page.evaluate("isDone('Eén')"))

    def test_empty_and_single_word_test(self):
        self.choose("Leeg")
        self.page.locator("#btn-start-test").click()
        self.assertIn("0 woorden", self.page.locator("#test-count").inner_text())
        self.assertTrue(self.page.locator("#btn-confirm-test").is_disabled())
        self.page.locator("#test-category").select_option(value="Eén")
        self.page.locator("#btn-confirm-test").click()
        self.answer("fout")
        self.page.locator("#btn-action").click()
        self.assertEqual(self.page.locator("#result-score").inner_text(), "0 / 1 goed (0%)")
        self.page.locator("#btn-again").click()
        self.answer("zon")
        self.page.locator("#btn-action").click()
        self.assertEqual(self.page.locator("#result-score").inner_text(), "1 / 1 goed (100%)")

    def test_result_works_with_older_cached_template(self):
        self.page.evaluate("document.querySelector('#tpl-result').content.querySelector('#result-category').remove()")
        self.choose("Eén")
        self.start_test()
        self.answer("zon")
        self.page.locator("#btn-action").click()
        self.assertTrue(self.page.locator("#result-category").is_visible())
        self.assertEqual(self.page.locator("#result-category").inner_text(), "📝 Categorie: Eén")

    def test_sync_carries_test_to_another_device(self):
        remote = {}

        def firebase(route):
            nonlocal remote
            request = route.request
            if request.method == "PUT":
                remote = json.loads(request.post_data)
                for field in ("sessions", "visited", "done"):
                    for key in remote[field]:
                        self.assertFalse(any(c in key for c in ".$#[]/"))
                        self.assertFalse(any(ord(c) < 32 for c in key))
            route.fulfill(json=remote)

        self.context.route("https://sync.example/**", firebase)
        self.choose("Dieren/woorden.")
        self.page.locator("#btn-start").click()
        self.answer("fout")
        self.page.locator("#btn-stop").click()
        self.page.evaluate("""() => {
          state.sync = {url: 'https://sync.example', code: 'test'};
        }""")
        self.start_test()
        first = self.page.evaluate("current().word")
        self.answer("fout")
        self.page.wait_for_function(
            "() => Object.values(state.sessions).some(s => s.activity === 'test' && s.words.some(w => w.status === 'wrong'))"
        )
        self.page.wait_for_timeout(300)
        self.assertTrue(remote.get("sessions"))

        other = self.browser.new_context(service_workers="block")
        try:
            other.route("**/data.json", lambda route: route.fulfill(json=WORDS))
            other.route("https://sync.example/**", firebase)
            other.add_init_script(
                "localStorage.setItem('saja.sync', JSON.stringify({url:'https://sync.example',code:'test'}));"
            )
            page = other.new_page()
            page.goto(self.url)
            page.locator("#category").wait_for()
            page.wait_for_function("() => !!savedFor('Dieren/woorden.', 'test')")
            self.assertTrue(page.evaluate("!!savedFor('Dieren/woorden.')"))
            self.assertTrue(page.evaluate("wasVisited('Dieren/woorden.')"))
            page.locator("#category").select_option(value="Dieren/woorden.")
            page.locator("#btn-resume-test").click()
            self.assertNotEqual(first, page.evaluate("current().word"))
            self.assertTrue(page.evaluate("(word) => state.stars.has(word)", first))
            self.assertEqual(page.evaluate("state.activity"), "test")
        finally:
            other.close()


class UpgradeHandler(QuietHandler):
    stage = 0
    offline = False
    old_worker = """
      const SHELL = "saja-shell-v24";
      const MEDIA = "saja-media-v1";
      const files = ["./", "./index.html", "./styles.css", "./app.js", "./data.json",
        "./manifest.webmanifest", "./icon-180.png", "./icon-512.png"];
      self.addEventListener("install", e => e.waitUntil(caches.open(SHELL)
        .then(c => c.addAll(files)).then(() => self.skipWaiting())));
      self.addEventListener("activate", e => e.waitUntil(caches.keys()
        .then(keys => Promise.all(keys.filter(k => k !== SHELL && k !== MEDIA).map(k => caches.delete(k))))
        .then(() => self.clients.claim())));
      self.addEventListener("fetch", e => {
        if (e.request.method !== "GET") return;
        if (new URL(e.request.url).pathname.includes("/audio/")) {
          e.respondWith(caches.open(MEDIA).then(async c => {
            const hit = await c.match(e.request);
            if (hit) return hit;
            const response = await fetch(e.request);
            if (response.ok) await c.put(e.request, response.clone());
            return response;
          }));
          return;
        }
        e.respondWith(caches.open(SHELL).then(async c => {
          const hit = await c.match(e.request, {ignoreSearch:true});
          const network = fetch(e.request).then(r => {
            if (r.ok) c.put(e.request, r.clone());
            return r;
          }).catch(() => hit);
          return hit || network;
        }));
      });
    """

    def do_GET(self):
        if self.offline:
            self.connection.shutdown(socket.SHUT_RDWR)
            self.connection.close()
            return
        path = self.path.split("?", 1)[0]
        if path == "/sw.js":
            content = self.old_worker if self.stage == 0 else (ROOT / "sw.js").read_text()
            if self.stage == 2:
                content = content.replace("saja-shell-v25", "saja-shell-v26")
            return self.respond(content, "application/javascript")
        if path in ("/", "/index.html"):
            content = (ROOT / "index.html").read_text()
            if self.stage == 0:
                content = content.replace('<p class="chip" id="result-category" hidden></p>', "")
            return self.respond(content, "text/html")
        if path == "/data.json":
            return self.respond(json.dumps(WORDS), "application/json")
        if path == "/audio/test.mp3":
            return self.respond("cached audio", "audio/mpeg")
        if path == "/app.js" and self.stage == 0:
            content = (ROOT / "app.js").read_text().split('if ("serviceWorker" in navigator) {')[0]
            content += """
              if ("serviceWorker" in navigator) window.addEventListener("load", () => {
                navigator.serviceWorker.register("sw.js").catch(() => {});
              });
            """
            return self.respond(content, "application/javascript")
        return super().do_GET()

    def respond(self, content, content_type):
        body = content.encode()
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Cache-Control", "public, max-age=600")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class ServiceWorkerUpgradeTests(unittest.TestCase):
    tearDownClass = classmethod(TestModeTests.tearDownClass.__func__)
    tearDown = TestModeTests.tearDown
    choose = TestModeTests.choose
    answer = TestModeTests.answer
    start_test = TestModeTests.start_test

    @classmethod
    def setUpClass(cls):
        UpgradeHandler.stage = 0
        UpgradeHandler.offline = False
        handler = functools.partial(UpgradeHandler, directory=str(ROOT))
        cls.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.playwright = sync_playwright().start()
        cls.browser = launch_browser(cls.playwright)
        cls.url = f"http://127.0.0.1:{cls.server.server_port}/"

    def setUp(self):
        self.context = self.browser.new_context()
        self.page = self.context.new_page()
        self.page.goto(self.url)
        self.page.wait_for_function("() => !!navigator.serviceWorker.controller")
        self.page.reload()
        self.page.locator("#category").wait_for()

    def test_existing_install_updates_without_losing_progress_and_works_offline(self):
        self.page.evaluate("localStorage.setItem('test-progress', 'keep')")
        self.assertEqual(self.page.evaluate("fetch('/audio/test.mp3').then(r => r.text())"), "cached audio")
        self.choose("Eén")
        self.start_test()
        self.page.locator("#entry").fill("zon")
        UpgradeHandler.stage = 1
        self.page.evaluate("""() => new Promise(async resolve => {
          navigator.serviceWorker.addEventListener('controllerchange', resolve, {once:true});
          await (await navigator.serviceWorker.getRegistration()).update();
        })""")
        self.assertEqual(self.page.locator("#entry").input_value(), "zon")
        self.page.reload()
        self.page.locator("#btn-resume-test").click()
        self.page.locator("#entry").fill("zon")
        UpgradeHandler.stage = 2
        self.page.evaluate("navigator.serviceWorker.getRegistration().then(r => r.update())")
        self.page.locator("#update-banner").wait_for()
        self.assertEqual(self.page.locator("#entry").input_value(), "zon")
        self.page.locator("#update-banner button").click()
        self.page.locator("#category").wait_for()
        self.assertEqual(self.page.evaluate("localStorage.getItem('test-progress')"), "keep")
        self.assertTrue(self.page.evaluate(
            "!!document.querySelector('#tpl-result').content.querySelector('#result-category')"
        ))
        UpgradeHandler.offline = True
        self.page.reload()
        self.page.locator("#btn-resume-test").click()
        self.assertFalse(self.page.evaluate(
            "fetch('/not-cached').then(() => true, () => false)"
        ))
        self.assertEqual(self.page.evaluate("fetch('/audio/test.mp3').then(r => r.text())"), "cached audio")
        self.answer("zon")
        self.page.locator("#btn-action").click()
        self.assertEqual(self.page.locator("#result-category").inner_text(), "📝 Categorie: Eén")
        self.assertEqual(self.page.locator("#result-score").inner_text(), "1 / 1 goed (100%)")


if __name__ == "__main__":
    unittest.main()
