/** Vite ?raw imports for test fixtures (raw pty scrollback captures). */
declare module "*.txt?raw" {
  const content: string;
  export default content;
}
