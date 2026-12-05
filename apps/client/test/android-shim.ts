// The Android app's bridge shim as the app injects it at document start, for the specs that run the page inside it
// (save-file.spec.ts, mobile-theme-mist.spec.ts).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** Bridge.shim(version, binary) of ShellPolicy.kt: its Kotlin raw string with the templates filled. */
export function androidShim(version: string) {
  const kotlin = readFileSync(resolve('../android/app/src/main/kotlin/dev/polyforge/android/ShellPolicy.kt'), 'utf8');
  const body = /fun shim\(version: String, binary: Boolean = true\): String = """\n([\s\S]*?)\n""".trimIndent\(\)/.exec(kotlin)?.[1];
  if (!body) throw new Error('ShellPolicy.kt: shim template not found');
  const values: Record<string, string> = {
    OBJECT: 'polyforgeAndroid', CHUNK: '262144', SAVE_FUNCTION: '__polyforgeAndroidSave', binary: 'true', 'JSONObject.quote(version)': JSON.stringify(version),
  };
  return body.replace(/\$\{([^}]+)\}|\$([A-Za-z_]+)/g, (_, braced: string | undefined, bare: string | undefined) => {
    const name = braced ?? bare!;
    if (!(name in values)) throw new Error(`ShellPolicy.kt: unknown template ${name}`);
    return values[name];
  });
}
