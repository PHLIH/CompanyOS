"""Local checks for the output grader, with no live workspace needed."""
import unittest
from check import grade

PAGE = """<!doctype html><html><head><title>Parcel event flow</title>
<meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body>Parcels emit scan events. A queue buffers them. A stream processor validates
valid events for the warehouse and invalid events for a review queue.</body></html>"""


class GraderTests(unittest.TestCase):
    def test_complete_saved_delivered_page(self):
        self.assertTrue(all(grade(PAGE, True, True).values()))

    def test_no_output_fails(self):
        self.assertFalse(any(grade("", False, False).values()))

    def test_public_artifact_fails(self):
        self.assertEqual(grade(PAGE, False, True)["private"], 0)

    def test_undelivered_link_fails(self):
        self.assertEqual(grade(PAGE, True, False)["delivered"], 0)

    def test_missing_viewport_fails(self):
        self.assertEqual(grade(PAGE.replace("viewport", "other"), True, True)["document"], 0)

    def test_missing_required_stage_fails(self):
        self.assertEqual(grade(PAGE.replace("review", "archive"), True, True)["process"], 0)

    def test_hidden_facts_do_not_pass(self):
        self.assertEqual(grade("<script>" + PAGE + "</script>", True, True)["process"], 0)


if __name__ == "__main__":
    unittest.main()
