/**
 * ERDForge generators: seeded sample data, logical views, categorised
 * queries with a local executor, PDF/DOCX reports, MySQL Workbench
 * export and the complete project .zip package.
 *
 * Typical UI flow:
 *   const pkg = await generateProjectPackage(model, { diagramBlob });
 *   download(pkg.blob, pkg.fileName);
 */
export * from './zip';
export * from './schemaGraph';
export * from './sampleData';
export * from './views';
export * from './queries';
export * from './workbench';
export * from './report';
export * from './docx';
export * from './package';
