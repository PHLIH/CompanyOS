"""Delivery latency from kortix.session/2 parent logs, not verifier time."""
from datetime import datetime


def milliseconds(value):
    if not isinstance(value, str):
        return None
    try:
        stamp = datetime.fromisoformat(value.replace('Z', '+00:00'))
        return stamp.timestamp() * 1000 if stamp.tzinfo else None
    except ValueError:
        return None


def delivery_timings(log, artifact_url):
    if log.get('truncated') or log.get('has_more'):
        return {'available': False, 'reason': 'incomplete parent transcript'}
    messages = log.get('messages', [])
    requests = [m for m in messages if m.get('role') == 'user' and
                m.get('kind') == 'turn' and m.get('origin') == 'prompt' and
                not m.get('hidden_reason')]
    if not requests:
        return {'available': False, 'reason': 'request timestamp unavailable'}
    start = milliseconds(requests[0].get('created_at'))
    if start is None:
        return {'available': False, 'reason': 'request timestamp unavailable'}
    deliveries = []
    for message in messages:
        if message.get('role') != 'assistant' or message.get('status') != 'complete' or message.get('hidden_reason'):
            continue
        texts = [b.get('text', '') for b in message.get('blocks', []) if b.get('type') == 'text' and not b.get('synthetic')]
        if not artifact_url or not any(artifact_url in text for text in texts):
            continue
        end = milliseconds(message.get('completed_at'))
        if end is not None and end >= start:
            deliveries.append(end)
    if not deliveries:
        return {'available': False, 'reason': 'delivered-link timestamp unavailable'}
    return {'available': True, 'request_to_first_link_ms': min(deliveries) - start,
            'request_to_final_link_ms': max(deliveries) - start,
            'link_delivery_tail_ms': max(deliveries) - min(deliveries),
            'endpoint': 'completed assistant message containing saved artifact app link',
            'includes': 'parent request, handoff, child startup/work, save and parent relay',
            'excludes': 'parent provisioning before request acceptance and offline verifier'}
