"""Create a complete, recoverable source archive without local runtime data."""
from pathlib import Path
import argparse,zipfile

PROJECT=Path(__file__).resolve().parents[1]
EXCLUDED={'.git','.gradle','.kotlin','.idea','build','__pycache__','node_modules'}
parser=argparse.ArgumentParser()
parser.add_argument('output',type=Path)
args=parser.parse_args()
destination=args.output.resolve()
destination.parent.mkdir(parents=True,exist_ok=True)
with zipfile.ZipFile(destination,'w',zipfile.ZIP_DEFLATED,compresslevel=9) as archive:
    for path in sorted(PROJECT.rglob('*')):
        relative=path.relative_to(PROJECT)
        if not path.is_file() or EXCLUDED.intersection(relative.parts):continue
        if path.resolve()==destination or path.name=='local.properties' or path.suffix in {'.pyc','.apk','.zip','.keystore','.jks'}:continue
        archive.write(path,Path(PROJECT.name)/relative)
with zipfile.ZipFile(destination) as archive:
    invalid=archive.testzip()
    if invalid:raise RuntimeError('Invalid archive member: '+invalid)
    print(f'{destination}: {len(archive.infolist())} files, {destination.stat().st_size} bytes')
