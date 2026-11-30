"""Headless regression against an explicitly configured, disposable local Umami.

Usage: python3 scripts/test-aggregate-browser.py --fixture /tmp/aggregate-fixture.json
The fixture contains websiteId, username and password for a local test database.
"""
import argparse
import json
from pathlib import Path
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright, expect

parser = argparse.ArgumentParser()
parser.add_argument('--fixture', required=True)
parser.add_argument('--base-url', default='http://127.0.0.1:3333')
parser.add_argument('--output', default='/tmp/puda-umami-query')
args = parser.parse_args()
assert urlparse(args.base_url).hostname in ('localhost', '127.0.0.1'), 'Local test services only.'
fixture = json.loads(Path(args.fixture).read_text())
query = {
    'version': 1,
    'range': {'startAt': 1793491200000, 'endAt': 1794096000000},
    'events': {'type': 'custom', 'names': ['purchase', 'view']},
    'groupBy': [{'id': 'product', 'field': {'kind': 'property', 'key': 'product', 'type': 'string'}}],
    'metrics': [
        {'id': 'events', 'op': 'count'},
        {'id': 'amount', 'op': 'sum', 'field': {'kind': 'property', 'key': 'amount', 'type': 'number'}},
    ],
    'orderBy': [{'field': 'amount', 'direction': 'desc'}],
    'page': {'limit': 2, 'includeTotal': True},
}

with sync_playwright() as p:
    browser = p.chromium.launch(channel='chrome', headless=True)
    context = browser.new_context(viewport={'width': 1440, 'height': 1000})
    context.route('**/*', lambda route: route.continue_() if urlparse(route.request.url).hostname in ('localhost', '127.0.0.1') else route.abort())
    login = context.request.post(args.base_url + '/api/auth/login', data={'username': fixture['username'], 'password': fixture['password']})
    assert login.status == 200, f'Local test login failed: {login.status}'
    token = login.json()['token']
    context.add_init_script('localStorage.setItem("umami.auth",' + json.dumps(json.dumps(token)) + ');')
    page = context.new_page()
    errors, calls = [], []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.on('request', lambda request: calls.append(request) if '/events/aggregate' in request.url and request.method == 'POST' else None)
    page.goto(args.base_url + '/websites/' + fixture['websiteId'] + '/query', wait_until='networkidle', timeout=90000)
    expect(page.get_by_role('button', name='Run query', exact=True)).to_be_enabled()
    assert not calls, 'Opening the panel must not execute or assess a query.'
    page.get_by_role('button', name='JSON', exact=True).first.click()
    editor = page.get_by_role('textbox', name='JSON request')
    editor.fill(json.dumps(query))
    page.get_by_role('button', name='Visual', exact=True).click()
    expect(page.get_by_role('button', name='Visual', exact=True)).to_have_attribute('aria-pressed', 'true')
    expect(page.get_by_role('textbox', name='Property key').first).to_have_value('product')
    page.get_by_role('button', name='JSON', exact=True).first.click()
    exported = json.loads(editor.input_value())
    assert exported['metrics'] == query['metrics']
    with page.expect_response(lambda response: '/aggregate/estimate?' in response.url) as assessed:
        page.get_by_role('button', name='Assess complexity', exact=True).click()
    assert assessed.value.status == 200, assessed.value.text()
    assert assessed.value.json()['estimates']['status'] in ('available', 'partial'), assessed.value.json()
    with page.expect_response(lambda response: response.url.endswith('/events/aggregate')) as executed:
        page.get_by_role('button', name='Run query', exact=True).click()
    assert executed.value.status == 200, executed.value.text()
    data = executed.value.json()
    assert [row['product'] for row in data['rows']] == ['B', 'A'], data
    assert data['rows'][0]['amount'] == '25.0000'
    assert data['page']['totalGroups'] == '3'
    expect(page.get_by_role('table')).to_contain_text('25.0000')
    assert len([request for request in calls if '/estimate?' in request.url]) == 1, 'Fresh assessment must be reused.'
    with page.expect_response(lambda response: response.url.endswith('/events/aggregate')) as next_page:
        page.get_by_role('button', name='Next', exact=True).click()
    assert next_page.value.json()['page']['offset'] == 2
    expect(page.get_by_role('table')).to_contain_text('Missing')
    with page.expect_response(lambda response: response.url.endswith('/events/aggregate')) as sorted_page:
        page.get_by_role('table').get_by_role('button', name='amount', exact=True).click()
    assert sorted_page.value.json()['page']['offset'] == 0
    assert sorted_page.value.json()['rows'][0]['amount'] == '0.0000'
    page.screenshot(path=args.output + '-desktop-results.png', full_page=True)
    editor.fill('{"version":999')
    expect(page.get_by_role('button', name='Run query', exact=True)).to_be_disabled()
    expect(page.get_by_role('button', name='Visual', exact=True)).to_be_disabled()
    editor.fill(json.dumps(query))
    page.set_viewport_size({'width': 390, 'height': 844})
    mobile_tabs = page.locator('[class*="mobileTabs"]')
    mobile_tabs.get_by_role('button', name='Edit', exact=True).click()
    page.get_by_role('button', name='Visual', exact=True).click()
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), 'Mobile viewport overflows.'
    page.screenshot(path=args.output + '-mobile-edit.png', full_page=True)
    mobile_tabs.get_by_role('button', name='Results', exact=True).click()
    expect(page.get_by_role('table')).to_be_visible()
    page.screenshot(path=args.output + '-mobile-results.png', full_page=True)
    page.set_viewport_size({'width': 1440, 'height': 1000})
    page.evaluate('localStorage.setItem("theme", "dark")')
    page.reload(wait_until='networkidle')
    expect(page.get_by_role('button', name='Run query', exact=True)).to_be_enabled()
    expect(page.locator('html')).to_have_attribute('data-theme', 'dark')
    page.screenshot(path=args.output + '-dark.png', full_page=True)
    anonymous = p.request.new_context()
    denied = anonymous.post(args.base_url + '/api/websites/' + fixture['websiteId'] + '/events/aggregate', data=query)
    assert denied.status == 401
    anonymous.dispose()
    assert not errors, errors
    print('PASS: no auto-run, visual/JSON round-trip, assessment reuse, real results, global sorting, pagination, invalid JSON, mobile layout, dark theme and anonymous denial.')
    context.close()
    browser.close()
