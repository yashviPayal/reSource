const API_URL = (import.meta.env.VITE_API_URL || 'http://localhost:4001/api').replace(/\/$/, '')

export type AppUser = { userId: string; username: string; email?: string }

function toAppUser(user: { id: string | number; name?: string; email?: string }): AppUser {
  return {
    userId: String(user.id),
    username: user.name || user.email?.split('@')[0] || 'User',
    email: user.email,
  }
}

export async function currentAppUser(): Promise<AppUser | null> {
  const token = authToken()
  try {
    const response = await fetch(`${API_URL}/auth/me`, {
      method: 'GET',
      credentials: 'include',
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      signal: AbortSignal.timeout(15000),
    })

    if (!response.ok) {
      if (response.status === 401) {
        localStorage.removeItem('auth_token')
        localStorage.removeItem('auth_user')
      }
      return null
    }

    const data = await response.json()
    if (data.user) {
      localStorage.setItem('auth_user', JSON.stringify(data.user))
      return toAppUser(data.user)
    }
    return null
  } catch {
    const cached = localStorage.getItem('auth_user')
    if (cached && token) {
      try {
        return toAppUser(JSON.parse(cached))
      } catch {
        return null
      }
    }
    return null
  }
}

export function authToken(): string | null {
  try {
    return localStorage.getItem('auth_token')
  } catch {
    return null
  }
}

export async function registerUser(email: string, password: string, name: string): Promise<AppUser> {
  const response = await fetch(`${API_URL}/auth/register`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(15000),
    body: JSON.stringify({
      email: email.trim().toLowerCase(),
      password,
      name: name.trim(),
    }),
  })

  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new Error(data.error || 'Registration failed.')
  }

  if (data.token) {
    localStorage.setItem('auth_token', data.token)
  }
  if (data.user) {
    localStorage.setItem('auth_user', JSON.stringify(data.user))
    return toAppUser(data.user)
  }
  throw new Error('Unexpected registration response from server.')
}

export async function loginUser(email: string, password: string): Promise<AppUser> {
  const response = await fetch(`${API_URL}/auth/login`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(15000),
    body: JSON.stringify({
      email: email.trim().toLowerCase(),
      password,
    }),
  })

  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new Error(data.error || 'Invalid email or password.')
  }

  if (data.token) {
    localStorage.setItem('auth_token', data.token)
  }
  if (data.user) {
    localStorage.setItem('auth_user', JSON.stringify(data.user))
    return toAppUser(data.user)
  }
  throw new Error('Unexpected login response from server.')
}

export async function logoutUser() {
  const token = authToken()
  try {
    await fetch(`${API_URL}/auth/logout`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      signal: AbortSignal.timeout(10000),
    })
  } catch {
    // Ignore network error on logout
  } finally {
    localStorage.removeItem('auth_token')
    localStorage.removeItem('auth_user')
  }
}
