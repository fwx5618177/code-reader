export interface BibliographySource {
  name: string;
  text?: string;
  error?: string;
}

export interface PaperPdfRequest {
  title: string;
  html: string;
  css: string;
  pageSize: 'A4' | 'Letter';
}
