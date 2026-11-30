import unittest
from timing import delivery_timings

URL = 'https://example.test/artifacts/synthetic'
def text(end, value=URL, **extra):
    return {'info': {'role': 'assistant', 'time': {'created': end - 10, 'completed': end}},
            'parts': [{'type': 'text', 'text': value, **extra}]}
REQUEST = {'info': {'role': 'user', 'time': {'created': 1000}}, 'parts': []}

class TimingTests(unittest.TestCase):
    def test_includes_handoff_gap_and_excludes_verifier(self):
        got = delivery_timings([REQUEST, text(9000)], URL)
        self.assertEqual(got['request_to_first_link_ms'], 8000)

    def test_polish_tail(self):
        got = delivery_timings([REQUEST, text(4000), text(9000)], URL)
        self.assertEqual(got['link_delivery_tail_ms'], 5000)
        self.assertEqual(got['request_to_final_link_ms'], 8000)

    def test_missing_request_is_not_zero(self):
        self.assertFalse(delivery_timings([text(9000)], URL)['available'])

    def test_unrelated_or_synthetic_text_is_not_delivery(self):
        self.assertFalse(delivery_timings([REQUEST, text(9000, 'working'), text(10000, synthetic=True)], URL)['available'])

    def test_tool_result_link_is_not_delivery(self):
        message = text(9000)
        message['parts'][0]['type'] = 'tool'
        self.assertFalse(delivery_timings([REQUEST, message], URL)['available'])

    def test_part_completion_wins(self):
        self.assertEqual(delivery_timings([REQUEST, text(9000, time={'end': 5000})], URL)['request_to_first_link_ms'], 4000)

if __name__ == '__main__':
    unittest.main()
