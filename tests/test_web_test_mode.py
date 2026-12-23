"""Browser regression tests for category tests. Requires Python Playwright and Chrome."""

import functools
import http.server
import json
import os
import shutil
import threading
import unittest
from pathlib import Path

from playwright.sync_api import sync_playwright


ROOT = Path(__file__).resolve().parents[1]
WORDS = {
    "categories": {"Dieren/woorden.": ["kat", "hond", "vis", "Kat"], "Eén": ["zon"], "Leeg": []},
    "audio": {},
}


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
        chrome = os.environ.get("CHROME_PATH") or shutil.which("google-chrome") or shutil.which("chromium")
        mac_chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
        if not chrome and Path(mac_chrome).exists():
            chrome = mac_chrome
        cls.browser = cls.playwright.chromium.launch(executable_path=chrome, headless=True)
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


if __name__ == "__main__":
    unittest.main()
