import {DataTypes} from 'sequelize';
import {ACCESS_KINDS, OFFICE_TYPES} from '../catalogue.js';

export const SCHEMA = 'identity';

/** Sequelize models for the `identity` Postgres schema. */
export function defineModels(sequelize) {
  const opts = (extra = {}) => ({
    schema: SCHEMA,
    freezeTableName: true,
    ...extra,
  });

  const User = sequelize.define(
    'user',
    {
      id: {
        type: DataTypes.UUID,
        primaryKey: true,
        defaultValue: DataTypes.UUIDV4,
      },
      name: {type: DataTypes.STRING, allowNull: false},
      email: {type: DataTypes.STRING, allowNull: false, unique: true},
      // legacy free-text label from before offices existed; kept, no longer shown or set
      office: {type: DataTypes.STRING, allowNull: false, defaultValue: ''},
      // the office the user belongs to; null only for national roles (administrators)
      officeId: {type: DataTypes.UUID},
      // the organisation the user belongs to (CB-19); set for every user once the seed has run
      organisationId: {type: DataTypes.UUID},
      status: {
        type: DataTypes.ENUM('Active', 'Suspended', 'Invited'),
        allowNull: false,
        defaultValue: 'Invited',
      },
      passwordHash: {type: DataTypes.STRING},
      mfaEnrolled: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      },
      // the 2FA secrets, encrypted unless IDENTITY_MFA_ENCRYPTION is off (CB-124, ../mfa-secrets.js)
      mfaSecret: {type: DataTypes.STRING},
      pendingMfaSecret: {type: DataTypes.STRING},
      // the one-time setup code an administrator gave (CB-102): only its hash, and until when it works
      setupCodeHash: {type: DataTypes.STRING},
      setupCodeExpiresAt: {type: DataTypes.DATE},
      // the time step of the last accepted authenticator code: a code is accepted once (CB-104)
      mfaLastStep: {type: DataTypes.INTEGER},
      inviteHash: {type: DataTypes.STRING, unique: true},
      inviteExpiresAt: {type: DataTypes.DATE},
      lastActiveAt: {type: DataTypes.DATE},
    },
    opts(),
  );

  const Role = sequelize.define(
    'role',
    {
      id: {type: DataTypes.STRING, primaryKey: true},
      label: {type: DataTypes.STRING, allowNull: false},
      desc: {type: DataTypes.TEXT, allowNull: false, defaultValue: ''},
      home: {type: DataTypes.STRING, allowNull: false, defaultValue: '/'},
      system: {type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true},
      perms: {type: DataTypes.JSONB, allowNull: false, defaultValue: []},
    },
    opts(),
  );

  const UserRole = sequelize.define(
    'user_role',
    {
      userId: {type: DataTypes.UUID, primaryKey: true},
      roleId: {type: DataTypes.STRING, primaryKey: true},
    },
    opts({timestamps: false}),
  );

  const SodRule = sequelize.define(
    'sod_rule',
    {
      id: {type: DataTypes.STRING, primaryKey: true},
      a: {type: DataTypes.STRING, allowNull: false},
      b: {type: DataTypes.STRING, allowNull: false},
      label: {type: DataTypes.STRING, allowNull: false},
      enabled: {type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true},
    },
    opts(),
  );

  const Setting = sequelize.define(
    'setting',
    {
      key: {type: DataTypes.STRING, primaryKey: true},
      value: {type: DataTypes.JSONB, allowNull: false},
    },
    opts(),
  );

  const Session = sequelize.define(
    'session',
    {
      id: {type: DataTypes.UUID, primaryKey: true},
      userId: {type: DataTypes.UUID, allowNull: false},
      refreshHash: {type: DataTypes.STRING, allowNull: false},
      // the sign-in time, kept through refreshes; the maximum session age counts from it (CB-100)
      startedAt: {type: DataTypes.DATE, allowNull: false},
      lastSeenAt: {type: DataTypes.DATE, allowNull: false},
      revokedAt: {type: DataTypes.DATE},
      ip: {type: DataTypes.STRING},
      // opened with 2FA (CB-103); null for a session stored before, which is never refused for it
      twoFactor: {type: DataTypes.BOOLEAN},
    },
    opts({indexes: [{fields: ['userId']}]}),
  );

  const AccessEvent = sequelize.define(
    'access_event',
    {
      id: {type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true},
      time: {type: DataTypes.DATE, allowNull: false},
      actorId: {type: DataTypes.UUID},
      actor: {type: DataTypes.STRING, allowNull: false},
      kind: {type: DataTypes.ENUM(...ACCESS_KINDS), allowNull: false},
      action: {type: DataTypes.STRING, allowNull: false},
      target: {type: DataTypes.STRING, allowNull: false, defaultValue: ''},
      detail: {type: DataTypes.TEXT, allowNull: false, defaultValue: ''},
    },
    opts({
      timestamps: false,
      indexes: [{fields: ['kind']}, {fields: ['time']}],
    }),
  );

  /** An office location (registry office or external body). Never deleted: suspended instead. */
  const Office = sequelize.define(
    'office',
    {
      id: {
        type: DataTypes.UUID,
        primaryKey: true,
        defaultValue: DataTypes.UUIDV4,
      },
      code: {type: DataTypes.STRING(5), allowNull: false, unique: true},
      name: {type: DataTypes.STRING, allowNull: false},
      type: {
        type: DataTypes.ENUM(...OFFICE_TYPES),
        allowNull: false,
        defaultValue: 'registry',
      },
      address: {type: DataTypes.TEXT, allowNull: false, defaultValue: ''},
      contact: {type: DataTypes.STRING, allowNull: false, defaultValue: ''},
      // the organisation the office belongs to (CB-19); set for every office once the seed has run
      organisationId: {type: DataTypes.UUID},
      status: {
        type: DataTypes.ENUM('Active', 'Suspended'),
        allowNull: false,
        defaultValue: 'Active',
      },
    },
    opts(),
  );

  /**
   * An organisation users and offices belong to (CB-19). Never deleted: suspended instead, which
   * stops its users from signing in.
   */
  const Organisation = sequelize.define(
    'organisation',
    {
      id: {
        type: DataTypes.UUID,
        primaryKey: true,
        defaultValue: DataTypes.UUIDV4,
      },
      code: {type: DataTypes.STRING(5), allowNull: false, unique: true},
      name: {type: DataTypes.STRING, allowNull: false},
      carrierCode: {type: DataTypes.STRING(4), allowNull: true},
      status: {
        type: DataTypes.ENUM('Active', 'Suspended'),
        allowNull: false,
        defaultValue: 'Active',
      },
    },
    opts(),
  );

  /**
   * An API key belonging to an organisation (CB-56), storing only a SHA-256 hash of its secret.
   */
  const OrganisationApiKey = sequelize.define(
    'organisation_api_key',
    {
      id: {
        type: DataTypes.UUID,
        primaryKey: true,
        defaultValue: DataTypes.UUIDV4,
      },
      organisationId: {type: DataTypes.UUID, allowNull: false},
      name: {type: DataTypes.STRING(100), allowNull: false},
      prefix: {type: DataTypes.STRING(24), allowNull: false},
      keyHash: {type: DataTypes.STRING(64), allowNull: false, unique: true},
      perms: {type: DataTypes.JSONB, allowNull: false, defaultValue: []},
      status: {
        type: DataTypes.ENUM('Active', 'Revoked'),
        allowNull: false,
        defaultValue: 'Active',
      },
      createdById: {type: DataTypes.UUID},
      createdByName: {type: DataTypes.STRING},
      revokedAt: {type: DataTypes.DATE},
      revokedById: {type: DataTypes.UUID},
      lastUsedAt: {type: DataTypes.DATE},
    },
    opts({indexes: [{fields: ['organisationId']}]}),
  );

  return {
    User,
    Role,
    UserRole,
    SodRule,
    Setting,
    Session,
    AccessEvent,
    Office,
    Organisation,
    OrganisationApiKey,
  };
}
