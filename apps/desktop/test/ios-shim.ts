// The iPhone app's bridge shim as the app injects it at document start, for the specs that run the page inside it
// (mobile-journey.spec.ts); android-shim.ts is the Android app's.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** Bridge.shim(version:origin:) of Bridge.swift for `origin`: its Swift string template with the interpolations filled. */
export function iosShim(version: string, origin: string) {
  const swift = readFileSync(resolve('../ios/PolyforgeCore/Sources/PolyforgeCore/Bridge.swift'), 'utf8');
  const body = /public static func shim\(version: String, origin: String\) -> String \{\n\s*"""\n([\s\S]*?)\n\s*"""/.exec(swift)?.[1];
  if (!body) throw new Error('Bridge.swift: shim template not found');
  const values: Record<string, string> = {
    'jsString(origin)': JSON.stringify(origin), 'jsString(version)': JSON.stringify(version), handlerName: 'polyforgeIOS',
    'jsString(backFunction)': JSON.stringify('__polyforgeIOSBack'), chunkBytes: '196608', maxText: '262144',
  };
  return body.replace(/\\\(([^)]*\)?)\)/g, (_, name: string) => {
    if (!(name in values)) throw new Error(`Bridge.swift: unknown interpolation ${name}`);
    return values[name];
  });
}
