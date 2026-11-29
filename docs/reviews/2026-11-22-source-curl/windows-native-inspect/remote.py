import subprocess,base64,sys
from pathlib import Path
s=Path(sys.argv[1]).read_text()
r=subprocess.run(['ssh','-oBatchMode=yes','-oStrictHostKeyChecking=yes','-oConnectTimeout=8','WE@192.168.50.140','powershell -NoProfile -EncodedCommand '+base64.b64encode(s.encode('utf-16le')).decode()],capture_output=True)
sys.stdout.buffer.write(r.stdout);sys.stderr.buffer.write(r.stderr);print('\n[exit code: %s]'%r.returncode);sys.exit(r.returncode)
