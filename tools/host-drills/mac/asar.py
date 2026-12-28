import sys,struct,json,hashlib,os
def load(p):
    f=open(p,'rb'); f.read(4); h=struct.unpack('<I',f.read(4))[0]; f.read(4); n=struct.unpack('<I',f.read(4))[0]
    return f,json.loads(f.read(n)),8+h
def walk(t,pre=''):
    for k,v in t['files'].items():
        if 'files' in v: yield from walk(v,pre+k+'/')
        else: yield pre+k,v
f,h,base=load(sys.argv[1])
if len(sys.argv)>2:
    for n,v in walk(h):
        p=os.path.join(sys.argv[2],n); os.makedirs(os.path.dirname(p),exist_ok=True)
        f.seek(base+int(v['offset'])); open(p,'wb').write(f.read(v['size']))
else:
    for n,v in walk(h):
        f.seek(base+int(v['offset'])); print(hashlib.sha256(f.read(v['size'])).hexdigest(),v['size'],n)
