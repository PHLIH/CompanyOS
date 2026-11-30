import unittest
from timing import delivery_timings

URL = 'https://example.test/artifacts/synthetic'
def text(second, value=URL, **extra):
    return {'role': 'assistant', 'status': 'complete', 'kind': 'turn',
            'created_at': '2026-01-01T00:00:01Z',
            'completed_at': f'2026-01-01T00:00:{second:02d}Z',
            'blocks': [{'type': 'text', 'text': value}], **extra}
REQUEST = {'role': 'user', 'origin': 'prompt', 'kind': 'turn',
           'created_at': '2026-01-01T00:00:01Z', 'blocks': []}
def log(*messages, **extra):
    return {'messages': list(messages), 'has_more': False, **extra}

class TimingTests(unittest.TestCase):
    def test_current_schema_includes_handoff_gap(self):
        self.assertEqual(delivery_timings(log(REQUEST, text(9)), URL)['request_to_first_link_ms'], 8000)

    def test_polish_tail(self):
        got = delivery_timings(log(REQUEST, text(4), text(9)), URL)
        self.assertEqual(got['link_delivery_tail_ms'], 5000)
        self.assertEqual(got['request_to_final_link_ms'], 8000)

    def test_missing_request_is_not_zero(self):
        self.assertFalse(delivery_timings(log(text(9)), URL)['available'])

    def test_unrelated_hidden_or_streaming_text_is_not_delivery(self):
        self.assertFalse(delivery_timings(log(REQUEST, text(9, 'working'), text(10, hidden_reason='superseded'), text(11, status='streaming')), URL)['available'])

    def test_tool_result_link_is_not_delivery(self):
        message = text(9)
        message['blocks'][0]['type'] = 'tool_result'
        self.assertFalse(delivery_timings(log(REQUEST, message), URL)['available'])

    def test_synthetic_link_not_delivery(self):
        message = text(9)
        message['blocks'][0]['synthetic'] = True
        self.assertFalse(delivery_timings(log(REQUEST, message), URL)['available'])

    def test_incomplete_pages_rejected(self):
        for flag in ('has_more', 'truncated'):
            self.assertFalse(delivery_timings(log(REQUEST, text(9), **{flag: True}), URL)['available'])

    def test_notification_not_request(self):
        self.assertFalse(delivery_timings(log({**REQUEST, 'origin': 'notification'}, text(9)), URL)['available'])

    def test_missing_or_invalid_completion_not_zero(self):
        for value in (None, 'bad', '2026-01-01T00:00:09'):
            self.assertFalse(delivery_timings(log(REQUEST, text(9, completed_at=value)), URL)['available'])

if __name__ == '__main__':
    unittest.main()
