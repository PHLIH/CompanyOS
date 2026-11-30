"""Delivery latency from the canonical timestamped parent transcript, not verifier time."""


def delivery_timings(messages, artifact_url):
    """Missing/truncated endpoints stay unknown. Input is kortix.transcript.v1 messages."""
    requests = [m for m in messages if m.get('info', {}).get('role') == 'user']
    if not requests:
        return {'available': False, 'reason': 'request timestamp unavailable'}
    start = requests[0].get('info', {}).get('time', {}).get('created')
    if not isinstance(start, (int, float)):
        return {'available': False, 'reason': 'request timestamp unavailable'}
    deliveries = []
    for message in messages:
        info = message.get('info', {})
        if info.get('role') != 'assistant':
            continue
        for part in message.get('parts', []):
            if part.get('type') != 'text' or part.get('synthetic') or part.get('ignored'):
                continue
            if not artifact_url or artifact_url not in part.get('text', ''):
                continue
            # Completion is conservative: the link is definitely delivered by this point.
            end = part.get('time', {}).get('end', info.get('time', {}).get('completed'))
            if isinstance(end, (int, float)) and end >= start:
                deliveries.append(end)
    if not deliveries:
        return {'available': False, 'reason': 'delivered-link timestamp unavailable'}
    return {'available': True, 'request_to_first_link_ms': min(deliveries) - start,
            'request_to_final_link_ms': max(deliveries) - start,
            'link_delivery_tail_ms': max(deliveries) - min(deliveries),
            'endpoint': 'assistant text completion containing saved artifact app link',
            'includes': 'parent request, handoff, child startup/work, save and parent relay',
            'excludes': 'parent provisioning before request acceptance and offline verifier'}
