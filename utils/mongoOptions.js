// utils/mongoOptions.js
// Opciones de mongoose.connect (mongoose 5) para el servidor y los scripts:
// las que quitan los avisos de deprecación al arrancar. No cambian datos ni
// índices: useCreateIndex solo usa createIndex en vez de ensureIndex para los
// mismos índices de los esquemas, y useFindAndModify:false usa el
// findOneAndUpdate nativo del driver en vez de findAndModify (mismo resultado).
// Sin syncIndexes.
//
// poolSize: conexiones a Mongo que puede abrir el proceso a la vez (driver 3.7:
// el valor por defecto era 5, poco para un evento con cientos de personas
// comprando, entrando y subiendo fotos a la vez). MONGO_POOL_SIZE, por defecto
// 20; un valor que no sea un entero entre 1 y 200 se ignora (con aviso) y se
// usa 20. Las conexiones se abren según hacen falta, no todas al arrancar.
const DEFAULT_POOL_SIZE = 20;
const MAX_POOL_SIZE = 200;

function poolSizeFromEnv(raw = process.env.MONGO_POOL_SIZE) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return DEFAULT_POOL_SIZE;
  const n = Number(String(raw).trim());
  if (Number.isInteger(n) && n >= 1 && n <= MAX_POOL_SIZE) return n;
  console.warn(`[mongo] MONGO_POOL_SIZE no válido (entero entre 1 y ${MAX_POOL_SIZE}); se usa ${DEFAULT_POOL_SIZE}`);
  return DEFAULT_POOL_SIZE;
}

module.exports = {
  useNewUrlParser: true,
  useUnifiedTopology: true,
  useFindAndModify: false,
  useCreateIndex: true,
  poolSize: poolSizeFromEnv(),
};
Object.defineProperty(module.exports, "poolSizeFromEnv", { value: poolSizeFromEnv, enumerable: false });
