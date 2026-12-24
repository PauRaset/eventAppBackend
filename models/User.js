const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const { neutralAlias } = require("../utils/publicName");

/* Visibilidad de asistencias por defecto (decisión de producto, opción B):
   - CUENTAS NUEVAS: 'public' (raíz y privacySettings).
   - Usuarios existentes que no la tienen guardada: 'followers', como siempre
     (sin migración). Por eso el default es una función: Mongoose también
     aplica los defaults al LEER un documento antiguo sin el campo (y el
     pre-save lo guardaría); con isNew solo los documentos nuevos reciben
     'public'. Los upserts (findOrCreateSpectatorDetailed) lo ponen explícito.
   El perfil privado (isPrivate) sigue mandando: utils/privacy.js canSee. */
const NEW_ACCOUNT_ATTENDANCES_VISIBILITY = "public";
const LEGACY_ATTENDANCES_VISIBILITY = "followers";
function attendancesVisibilityDefault() {
  return this && this.isNew === true ? NEW_ACCOUNT_ATTENDANCES_VISIBILITY : LEGACY_ATTENDANCES_VISIBILITY;
}

// Esquema compatible con login clásico + Firebase (teléfono)
const userSchema = new mongoose.Schema(
  {
    // ---- Identidad básica (mantengo lo que ya tenías) ----
    username: { type: String, required: true, trim: true },

    // email no requerido para permitir alta por teléfono/Firebase. Único solo
    // entre los emails de verdad: índice email_unique_partial (abajo).
    // Al crear por teléfono NO se guarda (campo ausente; ni null ni "").
    email: { type: String },

    // Guardamos SIEMPRE el hash aquí (nunca texto plano).
    // Nota: añadimos un virtual "passwordHash" para compatibilidad.
    password: { type: String },

    // Campos existentes en tu app (según capturas)
    entName: { type: String, default: "" }, // legado / compat
    entityName: { type: String, default: "" }, // nombre visible actual
    wUser: { type: String, default: "" }, // si lo usas
    profilePicture: { type: String, default: "" },
    instagram: { type: String, default: "" },
    bio: { type: String, default: "" },
    isPrivate: { type: Boolean, default: false },

    // ---- Privacidad social granular ----
    privacySettings: {
      attendancesVisibility: {
        type: String,
        enum: ["public", "followers", "private"],
        default: attendancesVisibilityDefault, // cuentas nuevas: 'public'
      },
      momentsVisibility: {
        type: String,
        enum: ["public", "followers", "private"],
        default: "followers",
      },
      locationVisibility: {
        type: String,
        enum: ["public", "followers", "private"],
        default: "private",
      },
    },

    attendancesVisibility: {
      type: String,
      enum: ["public", "followers", "private"],
      default: attendancesVisibilityDefault, // cuentas nuevas: 'public'
      index: true,
    },

    momentsVisibility: {
      type: String,
      enum: ["public", "followers", "private"],
      default: "followers",
      index: true,
    },

    locationVisibility: {
      type: String,
      enum: ["public", "followers", "private"],
      default: "private",
      index: true,
    },

    role: { type: String, enum: ["club", "spectator"], default: "spectator" },

    // ---- Alta del espectador (POST /api/users/me/onboarding) ----
    // PRIVADOS: solo salen en las respuestas del propio usuario. sanitizePublicUser
    // (utils/publicName.js) los quita y ninguna ruta de edición los acepta.
    // birthDate: 00:00 UTC del día de nacimiento; se fija una sola vez.
    birthDate: { type: Date, default: null },
    termsAcceptedAt: { type: Date, default: null },
    termsVersion: { type: String, default: null }, // TERMS_VERSION aceptada
    onboardingCompletedAt: { type: Date, default: null },
    // Intento de alta con una edad por debajo de MIN_AGE (la fecha NO se guarda).
    // Con esta marca el alta responde 403 underage sin aceptar otra fecha.
    ageGateFailedAt: { type: Date, default: null },

    // --- Social (seguidores / seguidos) ---
    followers: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
      default: [],
      index: true,
    },
    following: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
      default: [],
      index: true,
    },

    // --- Solicitudes de seguimiento para perfiles privados ---
    followRequestsReceived: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
      default: [],
      index: true,
    },
    followRequestsSent: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
      default: [],
      index: true,
    },

    followersCount: { type: Number, default: 0 },
    followingCount: { type: Number, default: 0 },

    facebookId: { type: String, unique: true, sparse: true },
    instagramId: { type: String, unique: true, sparse: true },

    // ---- Integración Firebase ----
    firebaseUid: {
      type: String,
      index: true,
      unique: true,
      sparse: true,
    },
    // Idioma de la app (emails y push): 'es' | 'ca' | 'en' | 'fr'. Sin valor = 'es'
    // (utils/userLanguage). Sin default: los usuarios existentes no cambian.
    language: { type: String, enum: ['es', 'ca', 'en', 'fr'] },
    phoneNumber: {
      type: String,
      index: true,
      unique: true,
      sparse: true,
    },

    // ---- Push notifications / Firebase Cloud Messaging ----
    fcmTokens: {
      type: [
        {
          token: {
            type: String,
            required: true,
            trim: true,
          },
          platform: {
            type: String,
            enum: ['ios', 'android', 'web', 'unknown'],
            default: 'unknown',
          },
          deviceName: {
            type: String,
            default: '',
          },
          lastSeenAt: {
            type: Date,
            default: Date.now,
          },
        },
      ],
      default: [],
    },

    // ---- Bloqueos (POST/DELETE /api/users/:id/block) ----
    // A quién he bloqueado yo. «Quién me ha bloqueado» se consulta por el índice
    // blockedUsers.user. Las dos direcciones cuentan: utils/privacy.js isBlocked.
    blockedUsers: {
      type: [
        {
          _id: false,
          user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
          at: { type: Date, default: Date.now },
        },
      ],
      default: [],
    },

    // ---- Preferencias de push (GET/PATCH /api/users/me/notification-prefs) ----
    // Solo deciden si se ENVÍA el push; la notificación dentro de la app se crea
    // igual. Las de entradas no tienen preferencia: siempre activas.
    notificationPrefs: {
      follows: { type: Boolean, default: true },
      photoReactions: { type: Boolean, default: true },
      newEventPhotos: { type: Boolean, default: true },
      promotions: { type: Boolean, default: true },
    },

    // ---- Moderación (POST /api/admin/reports/:id/resolve suspend_user) ----
    suspendedAt: { type: Date, default: null },
    // Motivo, solo si lo pone un script (scripts/listUsers.js --suspend: «cuenta
    // de prueba»). select:false: no sale en ninguna respuesta.
    suspendedReason: { type: String, select: false },

    // ---- Reset / creación de contraseña (nuevo) ----
    resetPasswordToken: { type: String, index: true },
    resetPasswordExpires: { type: Date },
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
      transform: (_doc, ret) => {
        // No exponer datos sensibles
        delete ret.password;
        delete ret.resetPasswordToken;
        delete ret.resetPasswordExpires;

        // Exponer siempre entityName para el frontend
        if (!ret.entityName && ret.entName) ret.entityName = ret.entName;

        return ret;
      },
    },
  }
);

/* -------------------------------- Virtuales ------------------------------- */
/**
 * Compatibilidad: algunos módulos pueden leer/escribir "passwordHash".
 * Este virtual mapea a "password" (que siempre almacena el hash).
 */
userSchema
  .virtual("passwordHash")
  .get(function () {
    return this.password;
  })
  .set(function (v) {
    this.password = v;
  });

// Índices útiles
// phoneNumber y firebaseUid ya tienen su índice (unique + sparse) en el campo.
// Las dos líneas { phoneNumber: 1 } / { firebaseUid: 1 } que había aquí nunca
// crearon nada (mismo nombre que el del campo) y con useCreateIndex daban error.
userSchema.index({ instagram: 1 });
// Email único PARCIAL: solo cuenta los emails de verdad (texto no vacío). Con
// el antiguo { unique, sparse } un email null o "" chocaba con otro igual, y
// con uno único sin sparse (como el de producción) dos cuentas SIN email
// chocaban: nadie nuevo podía registrarse por teléfono (duplicado_email).
// Para cambiarlo en una base existente: scripts/fixEmailIndex.js.
const EMAIL_INDEX_NAME = "email_unique_partial";
const EMAIL_PARTIAL_FILTER = { email: { $type: "string", $gt: "" } };
userSchema.index({ email: 1 }, { name: EMAIL_INDEX_NAME, unique: true, partialFilterExpression: EMAIL_PARTIAL_FILTER });
userSchema.index({ followersCount: 1 });
userSchema.index({ followingCount: 1 });
userSchema.index({ followRequestsReceived: 1 });
userSchema.index({ followRequestsSent: 1 });
userSchema.index({ "blockedUsers.user": 1 }); // quién me ha bloqueado
// Cuentas suspendidas (pocas): índice parcial, solo las que tienen fecha
userSchema.index({ suspendedAt: 1 }, { partialFilterExpression: { suspendedAt: { $type: "date" } } });
// Username sin distinguir mayúsculas (disponibilidad / unicidad en utils/onboarding.js).
// NO único todavía: antes hay que revisar los duplicados (scripts/findDuplicateUsernames.js).
userSchema.index(
  { username: 1 },
  { name: "username_ci", collation: { locale: "en", strength: 2 } }
);

/* ----------------------------- Hooks & helpers ---------------------------- */

function onlyUploadPath(input) {
  if (!input || typeof input !== 'string') return input;
  const i = input.indexOf('/uploads/');
  if (i !== -1) return input.slice(i); // mantiene desde /uploads/...
  return input; // ya es relativo o viene con otro formato (respetar)
}

// Normaliza email y sincroniza entityName <-> entName
userSchema.pre("save", function (next) {
  if (this.email) this.email = this.email.toLowerCase().trim();

  // Sincronía nombres
  if (!this.entityName && this.entName) this.entityName = this.entName;
  if (this.entityName && !this.entName) this.entName = this.entityName;

  if (this.profilePicture) {
    this.profilePicture = onlyUploadPath(this.profilePicture.trim());
  }

  // Sincronizar privacySettings con campos legacy/directos
  const normalizeVisibility = (value, fallback) => {
    const raw = (value || fallback).toString().toLowerCase().trim();
    if (["public", "followers", "private"].includes(raw)) return raw;
    return fallback;
  };

  const attendancesVisibility = normalizeVisibility(
    this.attendancesVisibility || this.privacySettings?.attendancesVisibility,
    "followers"
  );

  const momentsVisibility = normalizeVisibility(
    this.momentsVisibility || this.privacySettings?.momentsVisibility,
    "followers"
  );

  const locationVisibility = normalizeVisibility(
    this.locationVisibility || this.privacySettings?.locationVisibility,
    "private"
  );

  this.attendancesVisibility = attendancesVisibility;
  this.momentsVisibility = momentsVisibility;
  this.locationVisibility = locationVisibility;

  this.privacySettings = {
    attendancesVisibility,
    momentsVisibility,
    locationVisibility,
  };

  next();
});

// Encripta la contraseña SOLO si existe y cambió.
// Si ya parece un hash bcrypt ($2a/$2b/$2y...), no re-hashear.
userSchema.pre("save", async function (next) {
  if (!this.isModified("password") || !this.password) return next();

  const looksHashed =
    typeof this.password === "string" && /^\$2[aby]\$/.test(this.password);
  if (looksHashed) return next();

  try {
    const salt = await bcrypt.genSalt(10);
    this.password = await bcrypt.hash(this.password, salt);
    next();
  } catch (error) {
    next(error);
  }
});

// Asegura arrays únicos y counters sincronizados antes de guardar
userSchema.pre("save", function (next) {
  // Deduplicar manteniendo el orden original
  function uniqObjectIds(arr) {
    if (!Array.isArray(arr)) return arr;
    const seen = new Set();
    const out = [];
    for (const v of arr) {
      const key = v?.toString?.() ?? String(v);
      if (!seen.has(key)) {
        seen.add(key);
        out.push(v);
      }
    }
    return out;
  }

  if (Array.isArray(this.followers)) {
    this.followers = uniqObjectIds(this.followers);
    this.followersCount = this.followers.length;
  }
  if (Array.isArray(this.following)) {
    this.following = uniqObjectIds(this.following);
    this.followingCount = this.following.length;
  }
  if (Array.isArray(this.followRequestsReceived)) {
    this.followRequestsReceived = uniqObjectIds(this.followRequestsReceived);
  }
  if (Array.isArray(this.followRequestsSent)) {
    this.followRequestsSent = uniqObjectIds(this.followRequestsSent);
  }

  // Deduplicar FCM tokens
  if (Array.isArray(this.fcmTokens)) {
    const seen = new Set();
    this.fcmTokens = this.fcmTokens.filter((entry) => {
      const token = (entry?.token || '').trim();
      if (!token) return false;
      if (seen.has(token)) return false;
      seen.add(token);
      return true;
    });
  }

  next();
});

// Comparar contraseñas cuando exista password local (bcrypt)
userSchema.methods.matchPassword = async function (enteredPassword) {
  if (!this.password) return false;
  return bcrypt.compare(enteredPassword, this.password);
};

// Fijar contraseña programáticamente (hashea y asigna)
userSchema.methods.setPassword = async function (plain) {
  const salt = await bcrypt.genSalt(10);
  this.password = await bcrypt.hash(plain, salt);
  return this.password;
};

// Helper to safely convert to ObjectId
const toObjectId = (v) => {
  try {
    if (!v) return null;
    if (v instanceof mongoose.Types.ObjectId) return v;
    return new mongoose.Types.ObjectId(String(v));
  } catch {
    return null;
  }
};

// ---------------------------- Follow / Unfollow ----------------------------
userSchema.methods.follow = async function (targetId) {
  const me = this;
  const tid = toObjectId(targetId);
  if (!tid) throw new Error('TARGET_REQUIRED');
  if (me._id.equals(tid)) throw new Error('NO_SELF_FOLLOW');

  const User = mongoose.model('User');
  const target = await User.findById(tid);
  if (!target) throw new Error('TARGET_NOT_FOUND');

  // ¿ya le sigo?
  const already = me.following.some((id) => id.equals(tid));
  if (already) {
    return { changed: false, isFollowing: true };
  }

  me.following.push(tid);
  target.followers.push(me._id);

  me.followingCount = me.following.length;
  target.followersCount = target.followers.length;

  await Promise.all([me.save(), target.save()]);
  return { changed: true, isFollowing: true };
};

userSchema.methods.unfollow = async function (targetId) {
  const me = this;
  const tid = toObjectId(targetId);
  if (!tid) throw new Error('TARGET_REQUIRED');
  if (me._id.equals(tid)) throw new Error('NO_SELF_UNFOLLOW');

  const User = mongoose.model('User');
  const target = await User.findById(tid);
  if (!target) throw new Error('TARGET_NOT_FOUND');

  const beforeMe = me.following.length;
  const beforeTarget = target.followers.length;

  me.following = me.following.filter((id) => !id.equals(tid));
  target.followers = target.followers.filter((id) => !id.equals(me._id));

  const changed = me.following.length !== beforeMe || target.followers.length !== beforeTarget;

  me.followingCount = me.following.length;
  target.followersCount = target.followers.length;

  await Promise.all([me.save(), target.save()]);
  return { changed, isFollowing: false };
};

userSchema.methods.toggleFollow = async function (targetId) {
  const me = this;
  const tid = toObjectId(targetId);
  if (!tid) throw new Error('TARGET_REQUIRED');
  if (me._id.equals(tid)) throw new Error('NO_SELF_TOGGLE');

  const isFollowing = me.following.some((id) => id.equals(tid));
  if (isFollowing) {
    return this.unfollow(tid);
  } else {
    return this.follow(tid);
  }
};

// ------------------------- Follow Requests privados -------------------------
userSchema.methods.requestFollow = async function (targetId) {
  const me = this;
  const tid = toObjectId(targetId);
  if (!tid) throw new Error('TARGET_REQUIRED');
  if (me._id.equals(tid)) throw new Error('NO_SELF_FOLLOW_REQUEST');

  const User = mongoose.model('User');
  const target = await User.findById(tid);
  if (!target) throw new Error('TARGET_NOT_FOUND');

  const alreadyFollowing = me.following.some((id) => id.equals(tid));
  if (alreadyFollowing) {
    return {
      changed: false,
      isFollowing: true,
      requestPending: false,
      isPrivate: !!target.isPrivate,
    };
  }

  // Si el perfil no es privado, el request se convierte en follow normal.
  if (!target.isPrivate) {
    return this.follow(tid);
  }

  const alreadyPending =
    me.followRequestsSent.some((id) => id.equals(tid)) ||
    target.followRequestsReceived.some((id) => id.equals(me._id));

  if (alreadyPending) {
    return {
      changed: false,
      isFollowing: false,
      requestPending: true,
      isPrivate: true,
    };
  }

  me.followRequestsSent.push(tid);
  target.followRequestsReceived.push(me._id);

  await Promise.all([me.save(), target.save()]);

  return {
    changed: true,
    isFollowing: false,
    requestPending: true,
    isPrivate: true,
  };
};

userSchema.methods.cancelFollowRequest = async function (targetId) {
  const me = this;
  const tid = toObjectId(targetId);
  if (!tid) throw new Error('TARGET_REQUIRED');
  if (me._id.equals(tid)) throw new Error('NO_SELF_CANCEL_REQUEST');

  const User = mongoose.model('User');
  const target = await User.findById(tid);
  if (!target) throw new Error('TARGET_NOT_FOUND');

  const beforeMe = me.followRequestsSent.length;
  const beforeTarget = target.followRequestsReceived.length;

  me.followRequestsSent = me.followRequestsSent.filter((id) => !id.equals(tid));
  target.followRequestsReceived = target.followRequestsReceived.filter((id) => !id.equals(me._id));

  const changed =
    me.followRequestsSent.length !== beforeMe ||
    target.followRequestsReceived.length !== beforeTarget;

  await Promise.all([me.save(), target.save()]);

  return {
    changed,
    isFollowing: false,
    requestPending: false,
    isPrivate: !!target.isPrivate,
  };
};

userSchema.methods.acceptFollowRequest = async function (requesterId) {
  const target = this;
  const rid = toObjectId(requesterId);
  if (!rid) throw new Error('REQUESTER_REQUIRED');
  if (target._id.equals(rid)) throw new Error('NO_SELF_ACCEPT_REQUEST');

  const User = mongoose.model('User');
  const requester = await User.findById(rid);
  if (!requester) throw new Error('REQUESTER_NOT_FOUND');

  const wasPending =
    target.followRequestsReceived.some((id) => id.equals(rid)) ||
    requester.followRequestsSent.some((id) => id.equals(target._id));

  if (!wasPending) {
    return {
      changed: false,
      accepted: false,
      isFollowing: requester.following.some((id) => id.equals(target._id)),
    };
  }

  target.followRequestsReceived = target.followRequestsReceived.filter((id) => !id.equals(rid));
  requester.followRequestsSent = requester.followRequestsSent.filter((id) => !id.equals(target._id));

  const alreadyFollowing = requester.following.some((id) => id.equals(target._id));
  if (!alreadyFollowing) {
    requester.following.push(target._id);
    target.followers.push(requester._id);
  }

  requester.followingCount = requester.following.length;
  target.followersCount = target.followers.length;

  await Promise.all([requester.save(), target.save()]);

  return {
    changed: true,
    accepted: true,
    isFollowing: true,
  };
};

userSchema.methods.rejectFollowRequest = async function (requesterId) {
  const target = this;
  const rid = toObjectId(requesterId);
  if (!rid) throw new Error('REQUESTER_REQUIRED');
  if (target._id.equals(rid)) throw new Error('NO_SELF_REJECT_REQUEST');

  const User = mongoose.model('User');
  const requester = await User.findById(rid);
  if (!requester) throw new Error('REQUESTER_NOT_FOUND');

  const beforeTarget = target.followRequestsReceived.length;
  const beforeRequester = requester.followRequestsSent.length;

  target.followRequestsReceived = target.followRequestsReceived.filter((id) => !id.equals(rid));
  requester.followRequestsSent = requester.followRequestsSent.filter((id) => !id.equals(target._id));

  const changed =
    target.followRequestsReceived.length !== beforeTarget ||
    requester.followRequestsSent.length !== beforeRequester;

  await Promise.all([requester.save(), target.save()]);

  return {
    changed,
    accepted: false,
    isFollowing: false,
  };
};

// ------------------------- FCM tokens -------------------------
userSchema.methods.addFcmToken = async function ({
  token,
  platform = 'unknown',
  deviceName = '',
}) {
  const clean = (token || '').trim();
  if (!clean) return false;

  const existing = this.fcmTokens.find((t) => t.token === clean);

  if (existing) {
    existing.platform = platform || existing.platform || 'unknown';
    existing.deviceName = deviceName || existing.deviceName || '';
    existing.lastSeenAt = new Date();
  } else {
    this.fcmTokens.push({
      token: clean,
      platform,
      deviceName,
      lastSeenAt: new Date(),
    });
  }

  await this.save();
  return true;
};

userSchema.methods.removeFcmToken = async function (token) {
  const clean = (token || '').trim();
  if (!clean) return false;

  const before = this.fcmTokens.length;
  this.fcmTokens = this.fcmTokens.filter((t) => t.token !== clean);

  const changed = this.fcmTokens.length !== before;
  if (changed) {
    await this.save();
  }

  return changed;
};

/* ----------------------------------------------------------------------
   ÚNICO PUNTO DE CREACIÓN de espectadores desde Firebase (uid verificado).
   - Busca por firebaseUid; si no, una cuenta antigua por teléfono (como antes:
     si no tenía uid se le vincula).
   - Si no existe, la crea con un findOneAndUpdate ATÓMICO (upsert sobre
     firebaseUid): varias peticiones a la vez del mismo usuario nuevo crean UN
     solo documento. Si dos upserts chocan (E11000), se reintenta y se lee.
   - Siempre username de reserva neutralAlias(_id) y role 'spectator'. Sin email
     sintético y SIN usar el nombre del token como username: el username lo
     elige el usuario en el alta (POST /api/users/me/onboarding).
   - A un usuario existente NO le cambia nada (ni el username), salvo vincular
     el uid o rellenar el teléfono si le faltaban.
   Devuelve { user, created } (user es un documento de Mongoose).
---------------------------------------------------------------------- */
function cleanUid(uid) {
  return typeof uid === "string" ? uid.trim() : "";
}
function cleanPhone(phone) {
  return typeof phone === "string" && phone.trim() ? phone.trim() : null;
}

userSchema.statics.findOrCreateSpectatorDetailed = async function (uid, phone) {
  const User = this;
  const firebaseUid = cleanUid(uid);
  if (!firebaseUid) throw new Error("findOrCreateSpectator: falta el uid de Firebase");
  const phoneNumber = cleanPhone(phone);

  let lastReason = null; // motivo para el log si no se resuelve
  let lastAccounts = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // 1) Por uid
    const byUid = await User.findOne({ firebaseUid });
    if (byUid) {
      if (!byUid.phoneNumber && phoneNumber) {
        // Rellenar el teléfono verificado si falta (sin pisar nada; si otra
        // cuenta ya lo tiene, se deja como estaba)
        try {
          const r = await User.updateOne(
            { _id: byUid._id, phoneNumber: { $in: [null, ""] } },
            { $set: { phoneNumber } }
          );
          if (Number(r?.nModified ?? r?.modifiedCount ?? 0) > 0) byUid.phoneNumber = phoneNumber;
        } catch (err) {
          if (!err || err.code !== 11000) throw err;
        }
      }
      return { user: byUid, created: false };
    }

    // 2) Cuenta antigua por el teléfono verificado del token (utils/identityLink):
    //    una sola cuenta con ese teléfono (en cualquier formato), sin uid o con
    //    un uid que ya no existe en Firebase, y no eliminada -> se le vincula el
    //    uid. Antes solo con el teléfono exacto y firebaseUid null: con "" o con
    //    el teléfono en otro formato no se vinculaba y la creación chocaba.
    if (phoneNumber) {
      const { linkByVerifiedPhone } = require("../utils/identityLink");
      const r = await linkByVerifiedPhone(firebaseUid, phoneNumber, { where: "findOrCreateSpectator" });
      if (r.user) return { user: r.user, created: false };
      lastReason = r.reason;
      lastAccounts = r.accounts || [];
      // Como antes: la cuenta con ese teléfono tiene otro uid que sigue en
      // Firebase -> se devuelve esa cuenta, sin cambiarle el uid
      if (r.reason === "uid_distinto_activo" && r.other) {
        const other = await User.findById(r.other._id);
        if (other) return { user: other, created: false };
      }
      if (r.reason === "carrera") continue; // otra petición la cambió: se vuelve a leer
      if (r.reason === "cuenta_eliminada") {
        // El uid del token es el eliminado: el mismo error de siempre (401 account_deleted)
        const DeletedAccount = require("./DeletedAccount");
        if (await DeletedAccount.isDeletedUid(firebaseUid)) {
          const err = new Error("findOrCreateSpectator: cuenta eliminada");
          err.code = "ACCOUNT_DELETED";
          throw err;
        }
      }
      // Con una cuenta implicada (compartido, eliminada, Firebase sin
      // responder) no se crea otra con el mismo teléfono
      if (["telefono_compartido", "cuenta_eliminada", "firebase_no_disponible"].includes(r.reason)) break;
    }

    // 3) Crear (atómico). Nunca para un uid cuya cuenta se ha eliminado (o se
    //    está eliminando): POST /api/users/me/delete. Sin esto, una petición de
    //    la app entre el borrado en Mongo y en Firebase crearía una cuenta vacía.
    if (attempt === 0) {
      const DeletedAccount = require("./DeletedAccount");
      if (await DeletedAccount.isDeletedUid(firebaseUid)) {
        const err = new Error("findOrCreateSpectator: cuenta eliminada");
        err.code = "ACCOUNT_DELETED";
        throw err;
      }
    }
    const _id = new mongoose.Types.ObjectId();
    const insert = {
      _id,
      username: neutralAlias(_id),
      role: "spectator",
      // Cuenta nueva: asistencias públicas (en un upsert el default no sabe que es nueva)
      attendancesVisibility: NEW_ACCOUNT_ATTENDANCES_VISIBILITY,
      "privacySettings.attendancesVisibility": NEW_ACCOUNT_ATTENDANCES_VISIBILITY,
    };
    if (phoneNumber) insert.phoneNumber = phoneNumber;
    try {
      const res = await User.findOneAndUpdate(
        { firebaseUid },
        { $setOnInsert: insert },
        { upsert: true, new: true, setDefaultsOnInsert: true, rawResult: true }
      );
      const raw = res && res.value;
      if (!raw) continue;
      const user = raw instanceof mongoose.Document ? raw : User.hydrate(raw);
      const created = !(res.lastErrorObject && res.lastErrorObject.updatedExisting);
      return { user, created };
    } catch (err) {
      // Otra petición creó el usuario (firebaseUid) o usó el teléfono a la vez
      if (err && err.code === 11000) {
        const key = Object.keys(err.keyPattern || err.keyValue || {})[0] || "";
        lastReason = key === "phoneNumber" ? "telefono_en_uso_por_otra_cuenta" : key ? `duplicado_${key}` : "duplicado";
        if (key === "email") {
          // La cuenta nueva no lleva email: es el índice de email (único sin sparse ni parcial)
          console.error(`[identity] alta por teléfono bloqueada por el índice único de email (${err.message.match(/index: (\S+)/)?.[1] || "?"}): hay que cambiarlo por el parcial con scripts/fixEmailIndex.js`);
        }
        continue;
      }
      throw err;
    }
  }

  const last = await User.findOne({ firebaseUid });
  if (last) return { user: last, created: false };
  const reason = lastReason || "desconocido";
  const { logIdentity } = require("../utils/identityLink");
  logIdentity("warn", reason, { accounts: lastAccounts, where: "findOrCreateSpectator" });
  const err = new Error(`findOrCreateSpectator: no se pudo resolver el usuario (motivo: ${reason})`);
  err.code = "USER_UNRESOLVED";
  err.reason = reason;
  throw err;
};

/** Igual que findOrCreateSpectatorDetailed, pero devuelve solo el usuario. */
userSchema.statics.findOrCreateSpectator = async function (uid, phone) {
  const { user } = await this.findOrCreateSpectatorDetailed(uid, phone);
  return user;
};

/**
 * Compatibilidad: firma antigua. displayName y photoURL se IGNORAN (antes el
 * displayName del token se usaba como username, también para sustituir un
 * "user_…" existente, sin validar formato ni unicidad).
 */
// eslint-disable-next-line no-unused-vars
userSchema.statics.findOrCreateFromFirebase = async function ({ uid, phoneNumber, displayName, photoURL } = {}) {
  return this.findOrCreateSpectator(uid, phoneNumber);
};

const User = mongoose.model("User", userSchema);
User.EMAIL_INDEX_NAME = EMAIL_INDEX_NAME;
User.EMAIL_PARTIAL_FILTER = EMAIL_PARTIAL_FILTER;
module.exports = User;
