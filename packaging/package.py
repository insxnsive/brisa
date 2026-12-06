"""Build Brisa's self-contained Windows installer, portable app and source archive."""
from pathlib import Path
import argparse
import hashlib
import json
import os
import re
import runpy
import shutil
import subprocess
import sys
import xml.etree.ElementTree as ET
import zipfile
import urllib.request

REPO = Path(__file__).resolve().parents[1]
PROJECT = REPO / 'src/Brisa/Brisa.csproj'
PRIVATE_NAMES = {'.env', 'proton-session.json', 'session.json', 'state.json', 'settings.json', 'wireguard.conf', 'native-wiresock.conf', 'imported.conf', 'notifications-state.json'}
GENERATED = {'bin', 'obj', 'artifacts', 'dist', 'node_modules', '__pycache__', '.git', '.tools', '.hermes', 'build', 'vendor'}
PRIVATE_SUFFIXES = {'.conf', '.key', '.pem', '.pfx', '.p12'}
SOURCE_ROOTS = ('src', 'backend', 'tools/proton-confgen', 'tests', 'packaging', 'scripts', 'docs', '.github', '.config')
SOURCE_FILES = ('README.md', 'README.en.md', 'LICENSE', 'THIRD-PARTY-NOTICES.md', 'CHANGELOG.md', 'AGENTS.md', '.gitignore', '.gitattributes')
VERSION_PATTERN = re.compile(r'^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:alpha|beta|rc)\.(0|[1-9]\d*))?$')


def is_private(path):
    return path.name.lower() in PRIVATE_NAMES or path.name.lower().startswith('.env') or path.suffix.lower() in PRIVATE_SUFFIXES


def source_files(root):
    return sorted(p for p in root.rglob('*') if p.is_file() and not p.is_symlink()
                  and not (set(p.relative_to(root).parts) & GENERATED)
                  and not is_private(p)
                  and p.suffix.lower() not in {'.exe', '.dll', '.zip', '.pdb', '.pyc', '.nupkg'})


_DIGESTS = {}


def sha256_file(path):
    """Stream a file through SHA-256 once per (path, size, mtime) so a release run never re-hashes unchanged assets."""
    path = Path(path)
    stat = path.stat()
    key = (str(path.resolve()), stat.st_size, stat.st_mtime_ns)
    if key not in _DIGESTS:
        digest = hashlib.sha256()
        with path.open('rb') as handle:
            for block in iter(lambda: handle.read(1024 * 1024), b''):
                digest.update(block)
        _DIGESTS[key] = digest.hexdigest()
    return _DIGESTS[key]


def file_manifest(root):
    return {p.relative_to(root).as_posix(): {'bytes': p.stat().st_size,
            'sha256': sha256_file(p)}
            for p in sorted(root.rglob('*')) if p.is_file()
            and p.suffix.lower() != '.pdb' and p.name.lower() != 'createdump.exe'}


def validate_publish(root):
    if not (root / 'Brisa.exe').is_file():
        raise ValueError('Brisa executable is missing from publish output')
    for p in root.rglob('*'):
        if p.is_file() and (is_private(p) or p.is_symlink()):
            raise ValueError('Private state must never enter a distribution: ' + p.name)


def write_checksums(root):
    manifest = {k: v for k, v in file_manifest(root).items() if k != 'SHA256SUMS'}
    (root / 'SHA256SUMS').write_text(''.join(f"{v['sha256']}  {k}\n" for k, v in manifest.items()), encoding='utf-8')


def project_version():
    version = ET.parse(PROJECT).findtext('.//Version')
    if not version or not VERSION_PATTERN.fullmatch(version):
        raise ValueError('Project Version must be a stable or numbered prerelease version')
    return version


PROTON_VERSIONS_URL = 'https://raw.githubusercontent.com/ProtonVPN/python-proton-vpn-api-core/stable/versions.yml'
PROTON_CLIENT_VERSION_RE = re.compile(r'^\d+\.\d+\.\d+$')
_CLIENT_VERSION_SOURCE_RE = re.compile(r'^\s*var\s+ClientVersion\s*=\s*"([^"]*)"', re.MULTILINE)
_YML_VERSION_RE = re.compile(r'^version:\s*(\d+\.\d+\.\d+)\s*$', re.MULTILINE)


def default_proton_client_version(repo=REPO):
    """Baseline Proton client version checked into proton-confgen's api.go."""
    source = repo / 'tools/proton-confgen/internal/constants/api.go'
    if not source.is_file():
        raise ValueError('Proton client version source api.go is missing')
    match = _CLIENT_VERSION_SOURCE_RE.search(source.read_text(encoding='utf-8'))
    if not match or not PROTON_CLIENT_VERSION_RE.fullmatch(match.group(1)):
        raise ValueError('Proton client version in api.go must be a stable numeric version')
    return match.group(1)


def parse_proton_versions_yml(text, max_major=None):
    """Highest stable X.Y.Z release in upstream versions.yml, or None.

    Entries with a major version above `max_major` are ignored: a rogue release
    line should never outrank the audited baseline by a whole major version.
    """
    best, best_key = None, None
    for match in _YML_VERSION_RE.finditer(text or ''):
        key = tuple(int(part) for part in match.group(1).split('.'))
        if max_major is not None and key[0] > max_major:
            continue
        if best_key is None or key > best_key:
            best, best_key = match.group(1), key
    return best


def resolve_proton_client_version(repo=REPO, url=PROTON_VERSIONS_URL, timeout=3, fetcher=None):
    """Stamp the newest upstream release, never older than the api.go baseline.

    Offline builds, HTTP errors, malformed payloads and downgrade values all fall
    back to the baseline so packaging stays deterministic without network access.
    """
    baseline = default_proton_client_version(repo)
    try:
        if fetcher is not None:
            payload = fetcher(url, timeout)
        elif url.startswith('https://'):
            with urllib.request.urlopen(url, timeout=timeout) as response:
                payload = response.read()
        else:
            return baseline
    except Exception:
        return baseline
    if isinstance(payload, bytes):
        try:
            payload = payload.decode('utf-8')
        except UnicodeDecodeError:
            return baseline
    if not isinstance(payload, str):
        return baseline
    baseline_parts = tuple(int(part) for part in baseline.split('.'))
    fetched = parse_proton_versions_yml(payload, max_major=baseline_parts[0] + 1)
    if not fetched:
        return baseline
    if tuple(int(part) for part in fetched.split('.')) >= baseline_parts:
        return fetched
    return baseline


def run(args, cwd=REPO, **kwargs):
    return subprocess.run([str(x) for x in args], cwd=cwd, check=True, **kwargs)


def tool(name):
    found = shutil.which(name)
    if not found:
        raise RuntimeError(f'{name} is required to build Brisa')
    return Path(found)


def copy(source, target):
    if not source.is_file():
        raise FileNotFoundError(source)
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, target)


def collect_licenses(publish, dest, vendor):
    copy(REPO / 'LICENSE', dest / 'LICENSE')
    copy(REPO / 'THIRD-PARTY-NOTICES.md', dest / 'THIRD-PARTY-NOTICES.md')
    copy(REPO / 'tools/proton-confgen/LICENSE', dest / 'licenses/Proton-confgen-LICENSE.txt')
    node = tool('node')
    # npm's license is not Node's license: never silently substitute it.
    node_license = next((p for p in (node.parent / 'LICENSE', node.parent / 'LICENSE.txt') if p.is_file()), None)
    if not node_license:
        raise RuntimeError('Place the Node distribution LICENSE beside node.exe before packaging')
    copy(node_license, dest / 'licenses/Node-LICENSE.txt')
    assets = json.loads((PROJECT.parent / 'obj/project.assets.json').read_text(encoding='utf-8'))
    folders = list(assets.get('packageFolders', {}))
    packages = {name: info['path'] for name, info in assets.get('libraries', {}).items() if info.get('type') == 'package'}
    runtime = json.loads((publish / 'Brisa.runtimeconfig.json').read_text(encoding='utf-8'))
    for framework in runtime.get('runtimeOptions', {}).get('includedFrameworks', []):
        package_id = framework['name'].lower() + '.runtime.win-x64'
        packages[package_id + '/' + framework['version']] = package_id + '/' + framework['version']
    inventory = []
    for name, relative in packages.items():
        package = next((Path(folder) / relative for folder in folders if (Path(folder) / relative).is_dir()), None)
        if package is None:
            raise RuntimeError('Missing package notice source: ' + name)
        notices = [p for p in package.rglob('*') if p.is_file() and p.suffix.lower() not in {'.dll', '.pdb', '.xml'}
                   and any(s in p.name.lower() for s in ('license', 'notice', 'copying'))]
        for notice in notices:
            copy(notice, dest / 'licenses/NuGet' / name / notice.relative_to(package))
        nuspec = next(package.glob('*.nuspec'), None)
        if nuspec:
            copy(nuspec, dest / 'licenses/NuGet' / name / nuspec.name)
        inventory.append({'package': name, 'notices': [str(p.relative_to(package)).replace('\\', '/') for p in notices]})
    for p in vendor.rglob('*'):
        if p.is_file() and any(word in p.name.lower() for word in ('license', 'copying', 'notice')):
            copy(p, dest / 'licenses/Go' / p.relative_to(vendor))
    (dest / 'licenses/packages.json').write_text(json.dumps(inventory, indent=2), encoding='utf-8')


def source_commit(root=REPO):
    if (root / '.git').exists():
        commit = subprocess.run(['git', 'rev-parse', 'HEAD'], cwd=root, check=True, capture_output=True, text=True).stdout.strip()
    else:
        commit = json.loads((root / 'SOURCE-INFO.json').read_text(encoding='utf-8'))['sourceCommit']
    if not re.fullmatch(r'[0-9a-f]{40}', commit):
        raise ValueError('Invalid source commit metadata')
    return commit


def working_tree_dirty(root=REPO):
    """(dirty, porcelain text): tracked changes or untracked, non-ignored files differ from HEAD."""
    if not (root / '.git').exists():
        return False, ''
    status = subprocess.run(['git', 'status', '--porcelain'], cwd=root, check=True, capture_output=True, text=True).stdout
    return bool(status.strip()), status


def make_source_archive(archive, vendor, build_info):
    with zipfile.ZipFile(archive, 'w', zipfile.ZIP_DEFLATED) as z:
        z.writestr('SOURCE-INFO.json', json.dumps(build_info, indent=2))
        for top in SOURCE_ROOTS:
            root = REPO / top
            if root.is_dir():
                for p in source_files(root):
                    z.write(p, p.relative_to(REPO).as_posix())
        for name in SOURCE_FILES:
            p = REPO / name
            if p.is_file():
                z.write(p, name)
        for p in sorted(vendor.rglob('*')):
            if p.is_file():
                z.write(p, 'tools/proton-confgen/vendor/' + p.relative_to(vendor).as_posix())


def prepare_release_notes(artifacts, version):
    selector = runpy.run_path(str(Path(__file__).with_name('release.py')))['release_notes']
    notes = selector((REPO / 'CHANGELOG.md').read_text(encoding='utf-8'), version)
    path = Path(artifacts) / 'release-notes.md'
    path.write_text(notes, encoding='utf-8')
    return path


def package(skip_build=False, output=None, version=None, allow_dirty=False):
    actual_version = project_version()
    version = version or actual_version
    if not VERSION_PATTERN.fullmatch(version):
        raise ValueError('Invalid version')
    if version != actual_version and output is None:
        raise ValueError('Test versions require a separate --output directory')
    # The source archive and the commit stamp must describe the same tree.
    dirty, status = working_tree_dirty()
    if dirty and not allow_dirty:
        listing = '\n'.join(status.splitlines()[:10])
        raise RuntimeError('Working tree differs from HEAD, so the commit stamp would not match this build. '
                           'Commit or stash first, or pass --allow-dirty for a disposable build.\n' + listing)
    artifacts = Path(output).resolve() if output else REPO / 'artifacts'
    artifacts.mkdir(parents=True, exist_ok=True)
    # Disposable upgrade versions use the candidate's notes, not a made-up
    # historical entry. Both updater and GitHub notes are version-scoped.
    notes_path = prepare_release_notes(artifacts, actual_version)
    publish = artifacts / 'publish'
    dest = artifacts / 'staging'
    release = artifacts / 'releases'
    proton_version = default_proton_client_version(REPO)
    if not skip_build:
        proton_version = resolve_proton_client_version(REPO)
    print(f'Using Proton client version: {proton_version}')
    if not skip_build:
        # dotnet publish never deletes files left by earlier publishes; stale ones would ship.
        shutil.rmtree(publish, ignore_errors=True)
        run([tool('node'), 'build.mjs'], cwd=REPO / 'backend')
        run([tool('go'), 'build', '-trimpath',
             '-ldflags=-s -w -X protonvpn-wg-confgen/internal/constants.ClientVersion=' + proton_version,
             '-o', 'build/proton-confgen.exe', './cmd/protonvpn-wg'], cwd=REPO / 'tools/proton-confgen')
        run([tool('dotnet'), 'publish', PROJECT, '-c', 'Release', '-r', 'win-x64', '--self-contained', 'true',
             '-p:PublishSingleFile=false', '-p:PublishReadyToRun=true', '-p:Version=' + version, '-o', publish])
    validate_publish(publish)
    if dest.exists():
        shutil.rmtree(dest)
    shutil.copytree(publish, dest)
    copy(tool('node'), dest / 'runtime/node.exe')
    copy(REPO / 'backend/dist/backend.cjs', dest / 'backend/backend.cjs')
    copy(REPO / 'tools/proton-confgen/build/proton-confgen.exe', dest / 'resources/extra/proton-confgen/proton-confgen.exe')
    # Fixture UI cannot prove production initialization. Exercise the real
    # coordinator from the .NET-filled application working directory first.
    run([sys.executable, REPO / 'packaging/production_startup_smoke.py', dest], timeout=180)
    vendor = artifacts / 'go-vendor'
    run([tool('go'), 'mod', 'vendor', '-o', vendor], cwd=REPO / 'tools/proton-confgen')
    collect_licenses(publish, dest, vendor)
    copy(REPO / 'README.md', dest / 'README.md')
    copy(REPO / 'README.en.md', dest / 'README.en.md')
    for p in (REPO / 'docs').glob('*.md'):
        copy(p, dest / 'docs' / p.name)
    commit = source_commit()
    build_info = {'product': 'Brisa', 'version': version, 'sourceCommit': commit,
                  'protonClientVersion': proton_version,
                  'repository': 'https://github.com/insxnsive/brisa', 'license': 'GPL-3.0-or-later', 'dirty': dirty}
    make_source_archive(dest / 'source.zip', vendor, build_info)
    (dest / 'build-info.json').write_text(json.dumps(build_info, indent=2), encoding='utf-8')
    validate_publish(dest)
    (dest / 'manifest.sha256.json').write_text(json.dumps(file_manifest(dest), indent=2), encoding='utf-8')
    if release.exists():
        shutil.rmtree(release)
    run([tool('dotnet'), 'tool', 'restore'])
    run([tool('dotnet'), 'tool', 'run', 'vpk', 'pack', '--packId', 'Brisa', '--packVersion', version,
         '--packTitle', 'Brisa', '--packAuthors', 'insxnsive; GoLiveBypass contributors', '--packDir', dest,
         '--mainExe', 'Brisa.exe', '--channel', 'win', '--runtime', 'win-x64', '--delta', 'None',
         '--icon', REPO / 'src/Brisa/Assets/Brisa.ico', '--shortcuts', 'StartMenuRoot',
         '--releaseNotes', notes_path, '--outputDir', release, '--skip-updates'])
    copy(dest / 'source.zip', release / ('Brisa-' + version + '-source.zip'))
    write_checksums(release)
    result = {'version': version, 'protonClientVersion': proton_version, 'releaseDirectory': str(release), 'sourceCommit': commit, 'files': file_manifest(release)}
    (artifacts / 'delivery.json').write_text(json.dumps(result, indent=2), encoding='utf-8')
    print(json.dumps(result, indent=2))
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--skip-build', action='store_true')
    parser.add_argument('--output', type=Path)
    parser.add_argument('--version')
    parser.add_argument('--allow-dirty', action='store_true', help='build from a tree that differs from HEAD (stamped dirty; never publish)')
    args = parser.parse_args()
    package(args.skip_build, args.output, args.version, args.allow_dirty)
