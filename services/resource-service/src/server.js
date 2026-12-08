import 'dotenv/config'
import express from 'express'
import cors from 'cors'
import helmet from 'helmet'
import cookieParser from 'cookie-parser'
import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import pg from 'pg'
import { Resend } from 'resend'
import { pathToFileURL } from 'node:url'
import { validateLogin, validateRegister, validateResource } from './validation.js'

const { Pool } = pg
const app = express()
const PORT = Number(process.env.PORT || 4001)
const FRONTEND_URLS = (process.env.FRONTEND_URL || 'http://localhost:5173')
  .split(',')
  .map(value => value.trim().replace(/\/+$/, ''))
  .filter(Boolean)
const APP_NAME = process.env.APP_NAME || 'reSource'
const NODE_ENV = process.env.NODE_ENV || 'development'
const isProduction = NODE_ENV === 'production'
const databaseUrl = process.env.DATABASE_URL
const jwtSecret = process.env.JWT_SECRET || (isProduction ? '' : 'dev_only_resource_jwt_secret_change_me')
const jwtExpiresIn = process.env.JWT_EXPIRES_IN || '7d'
const resendApiKey = process.env.RESEND_API_KEY
const resendFrom = process.env.RESEND_FROM_EMAIL || `${APP_NAME} <noreply@example.com>`
const resend = resendApiKey ? new Resend(resendApiKey) : null
const BCRYPT_SALT_ROUNDS = 10
const AUTH_COOKIE_NAME = 'token'
const cookieOptions = {
  httpOnly: true,
  secure: isProduction,
  sameSite: isProduction ? 'none' : 'lax',
  maxAge: 7 * 24 * 60 * 60 * 1000,
}

if (!databaseUrl) console.warn('DATABASE_URL is not set. Configure it in the backend environment.')
if (!process.env.JWT_SECRET) {
  if (isProduction) {
    console.warn('JWT_SECRET is not set in production! Authentication endpoints will return 503 until JWT_SECRET is configured.')
  } else {
    console.warn('JWT_SECRET is not set. Using a development-only fallback secret.')
  }
}
if (!resend) console.warn('RESEND_API_KEY is not set. Email notifications are disabled.')

const pool = new Pool({
  connectionString: databaseUrl,
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : undefined,
  max: Number(process.env.DB_POOL_MAX || 10),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
})

const corsOptions = {
  origin(origin, callback) {
    if (!origin) return callback(null, true)
    const normalized = origin.replace(/\/+$/, '')
    if (
      FRONTEND_URLS.includes('*') ||
      FRONTEND_URLS.includes(normalized) ||
      normalized.endsWith('.vercel.app') ||
      normalized.includes('localhost') ||
      normalized.includes('127.0.0.1')
    ) {
      return callback(null, true)
    }
    return callback(new Error(`Origin ${origin} is not allowed by CORS.`))
  },
  credentials: true,
  methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  optionsSuccessStatus: 200,
}

app.disable('x-powered-by')
app.set('trust proxy', 1)
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }))
app.use(cors(corsOptions))
app.options('*', cors(corsOptions))
app.use(cookieParser())
app.use(express.json({ limit: '32kb' }))

function signUserToken(user) {
  return jwt.sign(
    {
      sub: String(user.id),
      userId: Number(user.id),
      name: user.name,
      email: user.email,
    },
    jwtSecret,
    { expiresIn: jwtExpiresIn },
  )
}

function extractToken(req) {
  const cookieToken = req.cookies?.[AUTH_COOKIE_NAME]
  if (cookieToken) return cookieToken
  const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '')
  return match ? match[1] : null
}

function requireAuth(req, res, next) {
  if (!jwtSecret) {
    return res.status(503).json({ error: 'Authentication is not configured yet. Set JWT_SECRET and restart the API.' })
  }
  const token = extractToken(req)
  if (!token) return res.status(401).json({ error: 'Please sign in to continue.' })
  try {
    const decoded = jwt.verify(token, jwtSecret)
    const userId = Number(decoded.userId ?? decoded.sub)
    if (!Number.isFinite(userId) || userId <= 0) {
      return res.status(401).json({ error: 'Your session is invalid or expired. Please sign in again.' })
    }
    req.auth = {
      sub: String(decoded.sub ?? userId),
      userId,
      name: typeof decoded.name === 'string' ? decoded.name : '',
      email: typeof decoded.email === 'string' ? decoded.email : '',
    }
    return next()
  } catch {
    return res.status(401).json({ error: 'Your session is invalid or expired. Please sign in again.' })
  }
}

app.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1')
    res.json({
      status: 'ok',
      service: 'resource-service',
      database: 'connected',
      authentication: jwtSecret ? 'configured' : 'not-configured',
      emailNotifications: resend ? 'configured' : 'disabled',
      timestamp: new Date().toISOString(),
    })
  } catch {
    res.status(503).json({ status: 'degraded', service: 'resource-service', database: 'disconnected' })
  }
})

app.post('/api/auth/register', async (req, res, next) => {
  try {
    if (!jwtSecret) {
      return res.status(503).json({ error: 'Authentication is not configured yet. Set JWT_SECRET and restart the API.' })
    }
    const { errors, value } = validateRegister(req.body)
    if (errors.length) return res.status(400).json({ error: errors.join(' ') })

    const exists = await pool.query('SELECT 1 FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1', [value.email])
    if (exists.rowCount) {
      return res.status(409).json({ error: 'An account with this email address already exists.' })
    }

    const passwordHash = await bcrypt.hash(value.password, BCRYPT_SALT_ROUNDS)
    const result = await pool.query(
      `INSERT INTO users (name, email, password_hash)
       VALUES ($1, LOWER($2), $3)
       RETURNING id, name, email, created_at`,
      [value.name, value.email, passwordHash],
    )
    const user = result.rows[0]
    const token = signUserToken(user)
    res.cookie(AUTH_COOKIE_NAME, token, cookieOptions)
    res.status(201).json({
      success: true,
      message: 'User registered successfully.',
      user: { id: user.id, name: user.name, email: user.email, createdAt: user.created_at },
      token,
    })
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'An account with this email address already exists.' })
    next(error)
  }
})

app.post('/api/auth/login', async (req, res, next) => {
  try {
    if (!jwtSecret) {
      return res.status(503).json({ error: 'Authentication is not configured yet. Set JWT_SECRET and restart the API.' })
    }
    const { errors, value } = validateLogin(req.body)
    if (errors.length) return res.status(400).json({ error: errors.join(' ') })

    const result = await pool.query(
      'SELECT id, name, email, password_hash, created_at FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1',
      [value.email],
    )
    const user = result.rows[0]
    if (!user) return res.status(401).json({ error: 'Invalid email or password.' })

    const valid = await bcrypt.compare(value.password, user.password_hash)
    if (!valid) return res.status(401).json({ error: 'Invalid email or password.' })

    const token = signUserToken(user)
    res.cookie(AUTH_COOKIE_NAME, token, cookieOptions)
    res.json({
      success: true,
      message: 'Login successful.',
      user: { id: user.id, name: user.name, email: user.email, createdAt: user.created_at },
      token,
    })
  } catch (error) { next(error) }
})

app.post('/api/auth/logout', (_req, res) => {
  const { maxAge: _maxAge, ...clearOpts } = cookieOptions
  res.clearCookie(AUTH_COOKIE_NAME, clearOpts)
  res.json({ success: true, message: 'Logged out successfully.' })
})

app.get('/api/auth/me', requireAuth, async (req, res, next) => {
  try {
    const result = await pool.query(
      'SELECT id, name, email, created_at, updated_at FROM users WHERE id = $1 LIMIT 1',
      [req.auth.userId],
    )
    if (!result.rowCount) return res.status(404).json({ error: 'User profile not found.' })
    const user = result.rows[0]
    res.json({
      success: true,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        createdAt: user.created_at,
        updatedAt: user.updated_at,
      },
    })
  } catch (error) { next(error) }
})

app.get('/api/resources', async (req, res, next) => {
  try {
    const { category, action, location, search, status = 'available', limit = '100', offset = '0' } = req.query
    const conditions = []
    const values = []
    const add = (sql, value) => { values.push(value); conditions.push(sql.replace('?', `$${values.length}`)) }
    if (status !== 'all') add('status = ?', status)
    if (category && category !== 'All') add('category = ?', category)
    if (action && action !== 'All') add('action = ?', action)
    if (location) add('location ILIKE ?', `%${String(location).slice(0, 120)}%`)
    if (search) {
      values.push(`%${String(search).slice(0, 120)}%`)
      const n = values.length
      conditions.push(`(title ILIKE $${n} OR description ILIKE $${n} OR location ILIKE $${n} OR category ILIKE $${n})`)
    }
    const safeLimit = Math.min(Math.max(Number.parseInt(String(limit), 10) || 100, 1), 200)
    const safeOffset = Math.max(Number.parseInt(String(offset), 10) || 0, 0)
    values.push(safeLimit, safeOffset)
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const result = await pool.query(
      `SELECT id, title, category, action, condition, location, description, status, created_at FROM resources ${where} ORDER BY created_at DESC LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values,
    )
    const countResult = await pool.query(`SELECT COUNT(*)::int AS count FROM resources ${where}`, values.slice(0, values.length - 2))
    res.json({ count: countResult.rows[0].count, resources: result.rows })
  } catch (error) { next(error) }
})

app.get('/api/resources/:id', async (req, res, next) => {
  try {
    if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: 'Invalid resource ID.' })
    const result = await pool.query('SELECT id, title, category, action, condition, location, description, status, created_at FROM resources WHERE id = $1', [req.params.id])
    if (!result.rowCount) return res.status(404).json({ error: 'Resource not found.' })
    res.json({ resource: result.rows[0] })
  } catch (error) { next(error) }
})

app.post('/api/resources', requireAuth, async (req, res, next) => {
  try {
    const { errors, value } = validateResource(req.body)
    if (errors.length) return res.status(400).json({ error: errors.join(' ') })
    const ownerEmail = (req.auth.email || (typeof req.body.owner_email === 'string' ? req.body.owner_email.trim() : '')).slice(0, 254) || null
    const result = await pool.query(
      `INSERT INTO resources (title, category, action, condition, location, description, owner_id, owner_sub, owner_email)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id, title, category, action, condition, location, description, status, created_at`,
      [value.title, value.category, value.action, value.condition, value.location, value.description, req.auth.userId, req.auth.sub, ownerEmail],
    )
    res.status(201).json({ message: 'Listing created.', resource: result.rows[0] })
  } catch (error) { next(error) }
})

app.delete('/api/resources/:id', requireAuth, async (req, res, next) => {
  try {
    if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: 'Invalid resource ID.' })
    const result = await pool.query(
      'DELETE FROM resources WHERE id = $1 AND (owner_id = $2 OR owner_sub = $3) RETURNING id',
      [req.params.id, req.auth.userId, req.auth.sub],
    )
    if (!result.rowCount) {
      const exists = await pool.query('SELECT 1 FROM resources WHERE id = $1', [req.params.id])
      if (!exists.rowCount) return res.status(404).json({ error: 'Resource not found.' })
      return res.status(403).json({ error: 'You can only delete listings you created.' })
    }
    res.json({ message: 'Listing deleted.' })
  } catch (error) { next(error) }
})

async function createClaimHandler(req, res, next) {
  try {
    const resourceId = req.params.id ?? req.body?.resource_id
    if (!/^\d+$/.test(String(resourceId || ''))) return res.status(400).json({ error: 'Invalid resource ID.' })
    const message = typeof req.body?.message === 'string' ? req.body.message.trim() : ''
    if (message.length > 500) return res.status(400).json({ error: 'Message must be 500 characters or fewer.' })
    const requesterName = String(req.body?.requester_name || req.auth.name || req.auth.email || req.auth.sub).trim().slice(0, 100)
    const requesterEmail = (req.auth.email || (typeof req.body?.requester_email === 'string' ? req.body.requester_email.trim() : '')).slice(0, 254) || null
    const result = await pool.query(
      `INSERT INTO claims (resource_id, resource_title, requester_id, requester_name, requester_email, requester_sub, owner_id, owner_email, message)
       SELECT id, title, $2, $3, $4, $5::text, owner_id, owner_email, $6
       FROM resources
       WHERE id = $1 AND status = 'available' AND owner_id IS DISTINCT FROM $2 AND owner_sub IS DISTINCT FROM $5::text
       RETURNING id, resource_id, resource_title, requester_name, requester_email, status, created_at`,
      [resourceId, req.auth.userId, requesterName, requesterEmail, req.auth.sub, message],
    )
    if (!result.rowCount) {
      const exists = await pool.query('SELECT status, owner_id, owner_sub FROM resources WHERE id = $1', [resourceId])
      if (!exists.rowCount) return res.status(404).json({ error: 'Resource not found.' })
      const row = exists.rows[0]
      if (Number(row.owner_id) === req.auth.userId || row.owner_sub === req.auth.sub) {
        return res.status(409).json({ error: 'You cannot request your own listing.' })
      }
      return res.status(409).json({ error: 'This item is no longer available for requests.' })
    }

    if (resend) {
      pool.query('SELECT title, owner_email FROM resources WHERE id = $1', [resourceId])
        .then(async ({ rows }) => {
          const resource = rows[0]
          if (!resource?.owner_email) return
          await resend.emails.send({
            from: resendFrom,
            to: resource.owner_email,
            subject: `New request for your listing: "${resource.title}"`,
            html: `
              <div style="font-family:sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#1a1a1a">
                <h2 style="margin-top:0;color:#16a34a">Someone wants your item &#127881;</h2>
                <p><strong>${requesterName}</strong> has requested your listing:</p>
                <div style="background:#f3f4f6;border-radius:8px;padding:16px;margin:16px 0">
                  <strong style="font-size:1.1em">${resource.title}</strong>
                  ${message ? `<p style="margin:8px 0 0;color:#555">&#8220;${message}&#8221;</p>` : ''}
                </div>
                <p style="color:#555">Sign in to <strong>${APP_NAME}</strong> to see the request and coordinate the handover.</p>
                <hr style="border:none;border-top:1px solid #e5e7eb;margin:24px 0" />
                <p style="font-size:12px;color:#9ca3af">You received this because someone requested your listing on ${APP_NAME}.</p>
              </div>
            `,
          }).catch(err => console.error('Email send error:', err))
        })
        .catch(err => console.error('Owner email lookup error:', err))
    }

    res.status(201).json({ message: 'Request saved.', claim: result.rows[0] })
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'You already have a pending request for this item.' })
    next(error)
  }
}

async function getMyClaimsHandler(req, res, next) {
  try {
    const received = await pool.query(
      `SELECT
         c.id,
         c.resource_id,
         r.title AS resource_title,
         r.category AS resource_category,
         r.location AS resource_location,
         c.requester_name,
         c.requester_email,
         c.message,
         c.status,
         c.created_at
       FROM claims c
       JOIN resources r ON r.id = c.resource_id
       WHERE r.owner_id = $1 OR r.owner_sub = $2 OR c.owner_id = $1
       ORDER BY c.created_at DESC`,
      [req.auth.userId, req.auth.sub],
    )

    const sent = await pool.query(
      `SELECT
         c.id,
         c.resource_id,
         r.title AS resource_title,
         r.category AS resource_category,
         r.location AS resource_location,
         c.requester_name,
         c.requester_email,
         c.message,
         c.status,
         c.created_at
       FROM claims c
       JOIN resources r ON r.id = c.resource_id
       WHERE c.requester_id = $1 OR c.requester_sub = $2
       ORDER BY c.created_at DESC`,
      [req.auth.userId, req.auth.sub],
    )

    res.json({
      received: received.rows,
      sent: sent.rows,
      claims: received.rows,
    })
  } catch (error) { next(error) }
}

async function updateClaimStatusHandler(req, res, next) {
  try {
    if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: 'Invalid claim ID.' })
    const { status } = req.body || {}
    if (!['approved', 'rejected', 'pending'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status. Must be pending, approved, or rejected.' })
    }
    const result = await pool.query(
      `UPDATE claims c
       SET status = $1, updated_at = NOW()
       FROM resources r
       WHERE c.id = $2 AND c.resource_id = r.id AND (r.owner_id = $3 OR r.owner_sub = $4 OR c.owner_id = $3)
       RETURNING c.id, c.resource_id, r.title AS resource_title, c.requester_name, c.requester_email, c.status, c.created_at`,
      [status, req.params.id, req.auth.userId, req.auth.sub],
    )
    if (!result.rowCount) {
      return res.status(404).json({ error: 'Claim not found or you do not have permission to manage it.' })
    }
    const updatedClaim = result.rows[0]
    if (status === 'approved') {
      await pool.query('UPDATE resources SET status = $1 WHERE id = $2', ['reserved', updatedClaim.resource_id])
    }

    if (resend && updatedClaim.requester_email) {
      const isApproved = status === 'approved'
      const title = updatedClaim.resource_title || 'Item'
      const subject = isApproved
        ? `Great news! Your request for "${title}" was approved 🎉`
        : `Update: Your request for "${title}"`
      const statusBanner = isApproved
        ? `<div style="background:#e6f2e5;color:#1e6845;padding:12px 16px;border-radius:8px;font-weight:bold;margin:16px 0;">Status: Approved ✅</div>`
        : `<div style="background:#fff0ed;color:#a53e2f;padding:12px 16px;border-radius:8px;font-weight:bold;margin:16px 0;">Status: Declined ❌</div>`
      const actionText = isApproved
        ? `<p>The owner approved your request. You can now coordinate handover or pickup directly on <strong>${APP_NAME}</strong>.</p>`
        : `<p>The owner was unable to fulfill your request at this time. Browse <strong>${APP_NAME}</strong> for more community items.</p>`

      resend.emails.send({
        from: resendFrom,
        to: updatedClaim.requester_email,
        subject,
        html: `
          <div style="font-family:sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#1a1a1a">
            <h2 style="margin-top:0;color:#16a34a">${APP_NAME} Request Update</h2>
            <p>Hi <strong>${updatedClaim.requester_name || 'there'}</strong>,</p>
            <p>There is an update on your request for <strong>${title}</strong>:</p>
            ${statusBanner}
            ${actionText}
            <hr style="border:none;border-top:1px solid #e5e7eb;margin:24px 0" />
            <p style="font-size:12px;color:#9ca3af">You received this notification because you sent a request on ${APP_NAME}.</p>
          </div>
        `,
      }).catch(err => console.error('Status email error:', err))
    }

    res.json({ message: `Claim marked as ${status}.`, claim: updatedClaim })
  } catch (error) { next(error) }
}

app.post('/api/resources/:id/claims', requireAuth, createClaimHandler)
app.post('/api/claims/:id', requireAuth, createClaimHandler)
app.post('/api/claims', requireAuth, createClaimHandler)

app.get('/api/my/claims', requireAuth, getMyClaimsHandler)
app.get('/api/claims/my', requireAuth, getMyClaimsHandler)

app.patch('/api/my/claims/:id', requireAuth, updateClaimStatusHandler)
app.patch('/api/claims/:id/status', requireAuth, updateClaimStatusHandler)
app.patch('/api/claims/:id', requireAuth, updateClaimStatusHandler)

app.use((_req, res) => res.status(404).json({ error: 'Endpoint not found.' }))
app.use((error, _req, res, _next) => {
  if (error.message && error.message.includes('is not allowed by CORS')) return res.status(403).json({ error: error.message })
  if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'Request body contains invalid JSON.' })
  console.error('API error:', error)
  res.status(500).json({ error: 'Something went wrong. Please try again.' })
})

export async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      email VARCHAR(254) NOT NULL UNIQUE,
      password_hash VARCHAR(255) NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `)
  await pool.query('CREATE INDEX IF NOT EXISTS idx_users_email ON users (LOWER(email))')
  await pool.query(`
    CREATE TABLE IF NOT EXISTS resources (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      title VARCHAR(120) NOT NULL,
      category VARCHAR(40) NOT NULL CHECK (category IN ('Books & Paper','Clothing','Electronics','Furniture','Household')),
      action VARCHAR(20) NOT NULL CHECK (action IN ('Donate','Reuse','Repair','Recycle')),
      condition VARCHAR(20) NOT NULL DEFAULT 'Good' CHECK (condition IN ('New','Like new','Good','Needs repair')),
      location VARCHAR(120) NOT NULL,
      description VARCHAR(1000) NOT NULL DEFAULT '',
      status VARCHAR(20) NOT NULL DEFAULT 'available' CHECK (status IN ('available','reserved','completed')),
      owner_id BIGINT,
      owner_sub VARCHAR(100),
      owner_email VARCHAR(254),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `)
  await pool.query('ALTER TABLE resources ADD COLUMN IF NOT EXISTS owner_id BIGINT')
  await pool.query('ALTER TABLE resources ADD COLUMN IF NOT EXISTS owner_sub VARCHAR(100)')
  await pool.query('ALTER TABLE resources ADD COLUMN IF NOT EXISTS owner_email VARCHAR(254)')
  await pool.query('CREATE INDEX IF NOT EXISTS idx_resources_owner ON resources (owner_id)')
  await pool.query('CREATE INDEX IF NOT EXISTS resources_owner_sub_idx ON resources (owner_sub)')
  await pool.query('CREATE INDEX IF NOT EXISTS resources_status_created_idx ON resources (status, created_at DESC)')
  await pool.query('CREATE INDEX IF NOT EXISTS resources_category_idx ON resources (category)')
  await pool.query(`
    CREATE TABLE IF NOT EXISTS claims (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      resource_id BIGINT NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
      resource_title VARCHAR(120),
      requester_id BIGINT,
      requester_name VARCHAR(100) NOT NULL,
      requester_email VARCHAR(254),
      requester_sub VARCHAR(100),
      owner_id BIGINT,
      owner_email VARCHAR(254),
      message VARCHAR(500) NOT NULL DEFAULT '',
      status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `)
  await pool.query('ALTER TABLE claims ADD COLUMN IF NOT EXISTS resource_title VARCHAR(120)')
  await pool.query('ALTER TABLE claims ADD COLUMN IF NOT EXISTS requester_id BIGINT')
  await pool.query('ALTER TABLE claims ADD COLUMN IF NOT EXISTS requester_sub VARCHAR(100)')
  await pool.query('ALTER TABLE claims ADD COLUMN IF NOT EXISTS owner_id BIGINT')
  await pool.query('ALTER TABLE claims ADD COLUMN IF NOT EXISTS owner_email VARCHAR(254)')
  await pool.query('ALTER TABLE claims ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()')
  await pool.query('ALTER TABLE claims ALTER COLUMN requester_email DROP NOT NULL')
  await pool.query('CREATE INDEX IF NOT EXISTS idx_claims_owner ON claims (owner_id)')
  await pool.query('CREATE INDEX IF NOT EXISTS idx_claims_requester ON claims (requester_id)')
  await pool.query('CREATE INDEX IF NOT EXISTS idx_claims_resource ON claims (resource_id)')
  await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS idx_claims_pending_unique ON claims (resource_id, requester_id) WHERE status = 'pending' AND requester_id IS NOT NULL")
  await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS claims_one_pending_per_user_idx ON claims (resource_id, requester_sub) WHERE status = 'pending' AND requester_sub IS NOT NULL")
  await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS claims_one_pending_per_email_idx ON claims (resource_id, LOWER(requester_email)) WHERE status = 'pending' AND requester_email IS NOT NULL")
  const count = await pool.query('SELECT COUNT(*)::int AS count FROM resources')
  if (count.rows[0].count === 0) {
    await pool.query(`INSERT INTO resources (title, category, action, condition, location, description) VALUES
      ('Java Programming Book', 'Books & Paper', 'Donate', 'Good', 'Ahmedabad, Gujarat', 'A useful Java book for a student starting out.'),
      ('Everyday cotton kurta', 'Clothing', 'Reuse', 'Like new', 'Ahmedabad, Gujarat', 'Clean and gently used. Looking for a new wardrobe.'),
      ('Desk lamp', 'Household', 'Repair', 'Needs repair', 'Gandhinagar, Gujarat', 'The lamp works intermittently and may need a wiring check.'),
      ('Study chair', 'Furniture', 'Donate', 'Good', 'Ahmedabad, Gujarat', 'A sturdy chair with some cosmetic wear.'),
      ('USB keyboard', 'Electronics', 'Recycle', 'Needs repair', 'Gandhinagar, Gujarat', 'A few keys do not respond. Could be useful for parts.')
    `)
  }
}

async function start() {
  try {
    await initializeDatabase()
    const server = app.listen(PORT, '0.0.0.0', () => console.log(`resource-service listening on port ${PORT}; database initialized`))
    const shutdown = async () => { server.close(); await pool.end(); process.exit(0) }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
  } catch (error) {
    console.error('Could not start resource-service. Check DATABASE_URL and PostgreSQL availability.', error)
    process.exit(1)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) start()
export { app, pool }
