from __future__ import annotations

import hashlib
import importlib
import json
import re
import shutil
import zipfile
from pathlib import Path

import pytest

from scripts.build_addon import build_addon

ROOT = Path(__file__).resolve().parents[1]
REPO = 'https://github.com/daxiaxiong88/zotero-research'


def test_built_release_can_be_discovered_by_native_and_userscript_updaters(tmp_path: Path) -> None:
    source = ROOT / 'scripts/build_release_metadata.py'
    assert source.is_file(), 'Release metadata generator is missing'
    module = importlib.import_module('scripts.build_release_metadata')
    package = build_addon(output=tmp_path / 'release.xpi')
    update_path, meta_path = module.build_metadata(package.xpi_path, tmp_path)
    feed = json.loads(update_path.read_text(encoding='utf-8'))
    addon = json.loads((ROOT / 'addon/manifest.json').read_text(encoding='utf-8'))
    update = feed['addons'][addon['applications']['zotero']['id']]['updates'][0]
    assert update['version'] == addon['version']
    digest = hashlib.sha256(package.xpi_path.read_bytes()).hexdigest()
    assert update['update_hash'] == 'sha256:' + digest
    assert update['update_link'] == (
        f"{REPO}/releases/download/v{addon['version']}/zotero-research-{addon['version']}.xpi"
    )
    assert update['applications']['zotero']['strict_max_version'] == '10.0.*'
    assert addon['applications']['zotero']['update_url'] == 'https://raw.githubusercontent.com/daxiaxiong88/zotero-research/main/updates.json'
    meta = meta_path.read_text(encoding='utf-8')
    script = (ROOT / 'userscripts/zotero-research-webai.user.js').read_text(encoding='utf-8')
    assert meta.strip() == script.split('// ==/UserScript==')[0].strip() + '\n// ==/UserScript=='
    assert re.search(r'@version\s+' + re.escape(feed['userscript']['version']) + r'\s', meta)
    assert f'@updateURL    {REPO}/releases/latest/download/zotero-research-webai.meta.js' in meta
    assert f'@downloadURL  {REPO}/releases/latest/download/zotero-research-webai.user.js' in meta


def test_metadata_check_detects_stale_feed_and_package(tmp_path: Path) -> None:
    module = importlib.import_module('scripts.build_release_metadata')
    package = build_addon(output=tmp_path / 'release.xpi')
    update_path, _ = module.build_metadata(package.xpi_path, tmp_path)
    module.build_metadata(package.xpi_path, tmp_path, check=True)
    update_path.write_text('{}', encoding='utf-8')
    with pytest.raises(ValueError, match='stale'):
        module.build_metadata(package.xpi_path, tmp_path, check=True)


@pytest.mark.parametrize('header', [
    '// @version 1.2.3',
    '// @version 1.2.3\n// ==/UserScript== extra',
    '// @version 1.2.3\n// ==/UserScript==\n// ==/UserScript==',
    '// ==UserScript==\n// @version 1.2.3\n// ==/UserScript==',
    '// @version 1.2.3\n// @version 1.2.4\n// ==/UserScript==',
    '// @version 1.2.3\n//   @version invalid\n// ==/UserScript==',
    '// @version\n1.2.3\n// ==/UserScript==',
    '// @version 1.2.3 extra\n// ==/UserScript==',
])
def test_metadata_rejects_invalid_header_before_writing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, header: str
) -> None:
    module = importlib.import_module('scripts.build_release_metadata')
    package = build_addon(output=tmp_path / 'release.xpi')
    shutil.copytree(ROOT / 'addon', tmp_path / 'addon')
    script = tmp_path / 'userscripts/zotero-research-webai.user.js'
    script.parent.mkdir()
    script.write_text(f'// ==UserScript==\n{header}\nrunBody();\n', encoding='utf-8')
    monkeypatch.setattr(module, 'ROOT', tmp_path)
    output = tmp_path / 'metadata'
    for check in (False, True):
        with pytest.raises(ValueError, match=r'UserScript|version'):
            module.build_metadata(package.xpi_path, output, check=check)
        assert not output.exists()


@pytest.mark.parametrize('change', ['missing', 'directory', 'extra', 'duplicate'])
def test_metadata_rejects_invalid_runtime_inventory(tmp_path: Path, change: str) -> None:
    module = importlib.import_module('scripts.build_release_metadata')
    package = build_addon(output=tmp_path / 'release.xpi')
    invalid = tmp_path / 'invalid.xpi'
    with zipfile.ZipFile(package.xpi_path) as src, zipfile.ZipFile(invalid, 'w') as dst:
        omitted = {'missing': 'bootstrap.js', 'directory': 'locale/zh-CN/'}.get(change)
        for name in src.namelist():
            if name != omitted:
                dst.writestr(name, src.read(name))
        if change == 'extra':
            dst.writestr('unlisted.js', b'')
        if change == 'duplicate':
            with pytest.warns(UserWarning, match='Duplicate'):
                dst.writestr('bootstrap.js', src.read('bootstrap.js'))
    for check in (False, True):
        with pytest.raises(ValueError, match='XPI file list'):
            module.build_metadata(invalid, tmp_path, check=check)


def test_checked_in_update_feed_and_meta_advertise_the_current_release() -> None:
    feed = json.loads((ROOT / 'updates.json').read_text(encoding='utf-8'))
    manifest = json.loads((ROOT / 'addon/manifest.json').read_text(encoding='utf-8'))
    version = manifest['version']
    addon_id = manifest['applications']['zotero']['id']
    assert feed['addons'][addon_id]['updates'][0]['version'] == version
    assert feed['userscript']['release'] == version
    script = (ROOT / 'userscripts/zotero-research-webai.user.js').read_text(encoding='utf-8')
    meta = (ROOT / 'userscripts/zotero-research-webai.meta.js').read_text(encoding='utf-8')
    assert meta.strip() == script.split('// ==/UserScript==')[0].strip() + '\n// ==/UserScript=='
    assert re.search(r'@version\s+' + re.escape(feed['userscript']['version']) + r'\s', meta)
