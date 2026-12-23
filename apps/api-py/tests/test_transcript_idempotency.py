from concurrent.futures import ThreadPoolExecutor

import pytest

from app.db.models import Transcript


@pytest.mark.usefixtures('signed_account')
def test_lost_response_replay_and_conflicting_payload(client, db_session):
    sid = client.post('/sessions', json={'mode': 'interview'}).json()['id']
    url = f'/sessions/{sid}/transcript'
    line = {'text': 'First accepted line', 'speaker': 'me', 'client_write_id': 'write-1'}
    first = client.post(url, json=line)
    assert first.status_code == 200
    # Treat the first committed response as lost; the retry must return that row.
    retry = client.post(url, json=line)
    assert retry.json() == first.json()
    assert db_session.query(Transcript).count() == 1
    assert client.post(url, json={**line, 'text': 'Different line'}).status_code == 409
    assert db_session.query(Transcript).one().text == 'First accepted line'


@pytest.mark.usefixtures('signed_account')
def test_concurrent_replay_and_session_scoping(client, db_session):
    sid = client.post('/sessions', json={'mode': 'interview'}).json()['id']
    line = {'text': 'Concurrent line', 'client_write_id': 'write-2'}
    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = list(pool.map(lambda _: client.post(f'/sessions/{sid}/transcript', json=line), range(2)))
    assert [r.status_code for r in responses] == [200, 200]
    assert responses[0].json() == responses[1].json()
    assert db_session.query(Transcript).count() == 1
    other = client.post('/sessions', json={'mode': 'interview'}).json()['id']
    assert client.post(f'/sessions/{other}/transcript', json=line).status_code == 200
    # Legacy clients without keys continue to create distinct rows.
    for _ in range(2):
        assert client.post(f'/sessions/{sid}/transcript', json={'text': 'Legacy'}).status_code == 200
    assert db_session.query(Transcript).count() == 4
