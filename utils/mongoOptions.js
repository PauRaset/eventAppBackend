// utils/mongoOptions.js
// Opciones de mongoose.connect (mongoose 5) para el servidor y los scripts:
// las que quitan los avisos de deprecación al arrancar. No cambian datos ni
// índices: useCreateIndex solo usa createIndex en vez de ensureIndex para los
// mismos índices de los esquemas, y useFindAndModify:false usa el
// findOneAndUpdate nativo del driver en vez de findAndModify (mismo resultado).
// Sin syncIndexes.
module.exports = {
  useNewUrlParser: true,
  useUnifiedTopology: true,
  useFindAndModify: false,
  useCreateIndex: true,
};
