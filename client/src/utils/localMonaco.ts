/** Where the api serves the code editor under strict browser egress. */
export const LOCAL_MONACO_PATH = 'assets/monaco/vs';

/** Points the code editor's loader at this origin; its default is a public CDN. */
export async function installLocalMonaco(base: string = document.baseURI): Promise<void> {
  const { loader } = await import('@monaco-editor/react');
  loader.config({ paths: { vs: new URL(LOCAL_MONACO_PATH, base).href } });
}
