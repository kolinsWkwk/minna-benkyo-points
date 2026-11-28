declare module "*.css";

declare module "*.png";

declare module "pdfjs-dist/build/pdf.worker.min.mjs" {
  const code: string;
  export default code;
}
