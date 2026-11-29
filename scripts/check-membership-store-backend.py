"""Run the released Lite route modules and Lua against two disposable local Redis instances."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
SERVER = os.environ.get('LITE_QA_REDIS_SERVER', 'redis-server')


def check(suite):
    with tempfile.TemporaryDirectory(prefix='lite-store-qa-') as directory:
        stage = Path(directory).resolve()
        assert stage.parent == Path(tempfile.gettempdir()).resolve()
        for name in ['lite-orders.cjs', 'lite-checkout.cjs', 'lite-vouchers.cjs', 'pioneer-backfill.cjs', suite]:
            shutil.copy2(ROOT / 'backend' / name, stage / name)
        for name in ['membership-policy.js', 'membership-duration.js']:
            shutil.copy2(ROOT / 'src/main' / name, stage / name)
        sock = stage / 'r.sock'
        server = subprocess.Popen([SERVER, '--port', '0', '--unixsocket', sock, '--unixsocketperm', '700',
                                   '--dir', stage, '--save', '', '--appendonly', 'no'], stdout=subprocess.DEVNULL)
        try:
            for _ in range(100):
                if sock.is_socket():
                    break
                if server.poll() is not None:
                    raise RuntimeError('Disposable Redis exited during startup')
                time.sleep(.025)
            if not sock.is_socket():
                raise RuntimeError('Disposable Redis socket unavailable')
            subprocess.run(['node', stage / suite], cwd=stage, check=True, timeout=45,
                           env={**os.environ, 'LITE_QA_REDIS_SOCKET': str(sock)})
        finally:
            server.terminate()
            server.wait(timeout=5)


if __name__ == '__main__':
    for test in ['lite-orders.integration.cjs', 'lite-checkout.integration.cjs']:
        check(test)
