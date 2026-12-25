"""Public asset policy shared by the local hub and the Pages builder."""
from pathlib import Path

ARCHIVE = 'listening-archive'
ARCHIVE_URL = f'/tools/{ARCHIVE}/'
PUBLIC_TYPES = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.json': 'application/json',
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
    '.webp': 'image/webp', '.avif': 'image/avif', '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2',
    '.ttf': 'font/ttf', '.otf': 'font/otf', '.txt': 'text/plain; charset=utf-8',
}


def public_asset(dist, name):
    """Return the allowed file and MIME type, rejecting hidden paths and symlinks."""
    path = Path(name)
    mime = PUBLIC_TYPES.get(path.suffix.lower())
    if not mime or path.is_absolute() or '\\' in name or '\x00' in name or dist.is_symlink():
        return None
    target = dist
    try:
        for part in path.parts:
            target = target / part
            if part.startswith('.') or target.is_symlink():
                return None
        return (target, mime) if target.is_file() else None
    except OSError:  # e.g. an overlong path supplied by an HTTP client
        return None
