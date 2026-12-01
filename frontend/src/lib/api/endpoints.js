// lib/api/endpoints.js — every backend call in one place, so components
// never build URLs themselves and route changes have a single edit site.
import api from './client';

// ── auth ──────────────────────────────────────────────────────────
export const authApi = {
  google: (idToken) => api.post('/auth/google', { id_token: idToken }).then(r => r.data),
  me: () => api.get('/auth/me').then(r => r.data),
  requestCollegeOtp: (collegeEmail) =>
    api.post('/auth/verify-college-email/request', { college_email: collegeEmail }).then(r => r.data),
  confirmCollegeOtp: (otp) =>
    api.post('/auth/verify-college-email/confirm', { otp }).then(r => r.data),
};

// ── events ────────────────────────────────────────────────────────
export const eventsApi = {
  list: (params = {}) => api.get('/events', { params }).then(r => r.data),
  // Cursor-paginated discovery feed: { items, next_cursor }. The server
  // caches the public part, so this is cheap to call per section.
  feed: (params = {}) => api.get('/events/feed', { params }).then(r => r.data),
  // Instant-search suggestions: a handful of lean rows.
  suggest: (q, signal) => api.get('/events/suggest', { params: { q }, signal }).then(r => r.data),
  get: (id) => api.get(`/events/${id}`).then(r => r.data),
  create: (body) => api.post('/events', body).then(r => r.data),
  tiers: (id) => api.get(`/events/${id}/tiers`).then(r => r.data),
  createTier: (id, body) => api.post(`/events/${id}/tiers`, body).then(r => r.data),

  toggleHype: (id) => api.post(`/events/${id}/hype`).then(r => r.data),
  hypeCount: (id) => api.get(`/events/${id}/hype`).then(r => r.data),

  reviews: (id) => api.get(`/events/${id}/reviews`).then(r => r.data),
  createReview: (id, body) => api.post(`/events/${id}/reviews`, body).then(r => r.data),

  toggleWishlist: (id) => api.post(`/events/${id}/wishlist`).then(r => r.data),

  banners: (id) => api.get(`/events/${id}/banners`).then(r => r.data),

  // media
  media: (id) => api.get(`/events/${id}/media`).then(r => r.data),
  uploadMedia: (id, file, placement = 'gallery', altText = '') => {
    const form = new FormData();
    form.append('file', file);
    form.append('placement', placement);
    form.append('alt_text', altText);
    // Content-Type is deliberately unset: the browser must add the
    // multipart boundary itself, and the JSON default would overwrite
    // it and break the upload.
    return api.post(`/events/${id}/media`, form, { headers: { 'Content-Type': undefined } }).then(r => r.data);
  },
  attachYoutube: (id, url, placement = 'hero_video', altText = '') =>
    api.post(`/events/${id}/media/youtube`, { url, placement, alt_text: altText }).then(r => r.data),
  updateMedia: (id, mediaId, body) => api.patch(`/events/${id}/media/${mediaId}`, body).then(r => r.data),
  reorderMedia: (id, ids) => api.post(`/events/${id}/media/reorder`, { ids }).then(r => r.data),
  deleteMedia: (id, mediaId) => api.delete(`/events/${id}/media/${mediaId}`).then(r => r.data),
};

// Storage maintenance. Removing media only marks the row; the file stays
// so a mistake is recoverable, and nothing reclaimed it afterwards.
export const mediaMaintenanceApi = {
  preview: (days = 30) => api.get('/media/sweep/preview', { params: { older_than_days: days } }).then(r => r.data),
  sweep: (days = 30) => api.post('/media/sweep', null, { params: { older_than_days: days } }).then(r => r.data),
};

// The college's own events and analytics, scoped to whichever colleges
// the caller administers (a super admin sees all of them).
export const collegeAdminApi = {
  scope: () => api.get('/college-admin/scope').then(r => r.data),
  events: (collegeId) =>
    api.get('/college-admin/events', { params: collegeId ? { college_id: collegeId } : {} }).then(r => r.data),
  setEventState: (eventId, state) =>
    api.patch(`/college-admin/events/${eventId}`, { state }).then(r => r.data),
  analytics: (collegeId, months = 8) =>
    api.get('/college-admin/analytics', {
      params: { ...(collegeId ? { college_id: collegeId } : {}), months },
    }).then(r => r.data),
};

// ── organizer-side event management ───────────────────────────────
// Distinct from eventsApi: that is the public read path, this is the
// owner's editor. Price is absent by design — the server refuses it.
export const orgEventsApi = {
  get: (id) => api.get(`/org-events/${id}`).then(r => r.data),
  update: (id, patch) => api.patch(`/org-events/${id}`, patch).then(r => r.data),
  updateTier: (id, tierId, patch) =>
    api.patch(`/org-events/${id}/tiers/${tierId}`, patch).then(r => r.data),
};

// ── ticket groups ─────────────────────────────────────────────────
// Joining is by key rather than by invitation: there is no user
// directory to invite from, and creating one would make every account
// searchable by strangers.
export const groupsApi = {
  mine: () => api.get('/ticket-groups/mine').then(r => r.data),
  get: (id) => api.get(`/ticket-groups/${id}`).then(r => r.data),
  create: (eventId) => api.post('/ticket-groups', { event_id: eventId }).then(r => r.data),
  join: (key) => api.post('/ticket-groups/join', { key }).then(r => r.data),
  assign: (id, userId) => api.post(`/ticket-groups/${id}/assign`, { user_id: userId }).then(r => r.data),
  unassign: (id, userId) => api.post(`/ticket-groups/${id}/unassign`, { user_id: userId }).then(r => r.data),
  removeMember: (id, userId) => api.delete(`/ticket-groups/${id}/members/${userId}`).then(r => r.data),
  rotateKey: (id) => api.post(`/ticket-groups/${id}/rotate-key`).then(r => r.data),
};

// ── orders & tickets ──────────────────────────────────────────────
export const ordersApi = {
  create: (body) => api.post('/orders', body).then(r => r.data),
  verifyPayment: (orderId, body) =>
    api.post(`/orders/${orderId}/verify-payment`, body).then(r => r.data),
  // Server-side reconciliation against Razorpay, for when the in-page
  // callback never runs (redirect-based methods navigate the page away).
  sync: (orderId) => api.post(`/orders/${orderId}/sync`).then(r => r.data),
  get: (orderId) => api.get(`/orders/${orderId}`).then(r => r.data),
};

export const ticketsApi = {
  get: (id) => api.get(`/tickets/${id}`).then(r => r.data),
  scan: (body) => api.post('/tickets/scan', body).then(r => r.data),
  assign: (ticketId, body) => api.post(`/tickets/${ticketId}/assign`, body).then(r => r.data),
  respondToAssignment: (assignmentId, accept) =>
    api.post(`/tickets/assignments/${assignmentId}/respond`, { accept }).then(r => r.data),
};

// ── me ────────────────────────────────────────────────────────────
export const meApi = {
  // `upcoming` returns only tickets for events that have not ended, soonest first.
  tickets: (params = {}) => api.get('/users/me/tickets', { params }).then(r => r.data),
  wishlist: () => api.get('/users/me/wishlist').then(r => r.data),
  following: () => api.get('/users/me/following').then(r => r.data),
  reviews: () => api.get('/users/me/reviews').then(r => r.data),
};

// ── notifications ─────────────────────────────────────────────────
export const notificationsApi = {
  list: (unreadOnly = false) =>
    api.get('/notifications', { params: { unread_only: unreadOnly } }).then(r => r.data),
  unreadCount: () => api.get('/notifications/unread-count').then(r => r.data),
  markRead: (id) => api.post(`/notifications/${id}/read`).then(r => r.data),
  markAllRead: () => api.post('/notifications/read-all').then(r => r.data),
  preferences: () => api.get('/notification-preferences').then(r => r.data),
  setPreference: (body) => api.put('/notification-preferences', body).then(r => r.data),
};

// ── theft reports ─────────────────────────────────────────────────
export const theftApi = {
  file: (ticketId, reason) => api.post('/theft-reports', { ticket_id: ticketId, reason }).then(r => r.data),
  mine: () => api.get('/theft-reports/mine').then(r => r.data),
  queue: (status = 'pending') => api.get('/theft-reports', { params: { status } }).then(r => r.data),
  approve: (id, note) => api.post(`/theft-reports/${id}/approve`, { note }).then(r => r.data),
  reject: (id, note) => api.post(`/theft-reports/${id}/reject`, { note }).then(r => r.data),
};

// ── prime pass ────────────────────────────────────────────────────
export const primePassApi = {
  plans: () => api.get('/prime-pass/plans').then(r => r.data),
  mine: () => api.get('/prime-pass/me').then(r => r.data),
  createOrder: (plan) => api.post('/prime-pass/orders', { plan }).then(r => r.data),
  verify: (passId, body) => api.post(`/prime-pass/orders/${passId}/verify`, body).then(r => r.data),
  sync: (passId) => api.post(`/prime-pass/orders/${passId}/sync`).then(r => r.data),
};

// ── gate control (organizer) ──────────────────────────────────────
export const gateApi = {
  status: (eventId) => api.get(`/events/${eventId}/gate`).then(r => r.data),
  revealQr: (eventId) => api.post(`/events/${eventId}/gate/reveal-qr`).then(r => r.data),
  hideQr: (eventId) => api.post(`/events/${eventId}/gate/hide-qr`).then(r => r.data),
  open: (eventId) => api.post(`/events/${eventId}/gate/open`).then(r => r.data),
  close: (eventId) => api.post(`/events/${eventId}/gate/close`).then(r => r.data),
};

// ── orgs ──────────────────────────────────────────────────────────
export const orgsApi = {
  get: (id) => api.get(`/org-groups/${id}`).then(r => r.data),
  create: (body) => api.post('/org-groups', body).then(r => r.data),
  events: (id) => api.get(`/org-groups/${id}/events`).then(r => r.data),
  members: (id) => api.get(`/org-groups/${id}/members`).then(r => r.data),
  payouts: (id) => api.get(`/org-groups/${id}/payouts`).then(r => r.data),
  score: (id) => api.get(`/org-groups/${id}/score`).then(r => r.data),
  toggleFollow: (id) => api.post(`/org-groups/${id}/follow`).then(r => r.data),
  toggleContactBlock: (id) => api.post(`/org-groups/${id}/contact-block`).then(r => r.data),
};

// ── bulk purchase ─────────────────────────────────────────────────
export const bulkApi = {
  mine: () => api.get('/bulk-purchase-requests/mine').then(r => r.data),
  forEvent: (eventId) =>
    api.get('/bulk-purchase-requests', { params: { event_id: eventId } }).then(r => r.data),
  create: (body) => api.post('/bulk-purchase-requests', body).then(r => r.data),
  review: (id, approve) =>
    api.post(`/bulk-purchase-requests/${id}/review`, { approve }).then(r => r.data),
};

// ── organizer dashboard (role-aware) ──────────────────────────────
// Every response is already shaped for the caller's role by the server;
// the UI renders what arrives and does not decide what a role may see.
export const orgDashboardApi = {
  dashboard: (orgId) => api.get(`/org-groups/${orgId}/dashboard`).then(r => r.data),
  attendees: (eventId, params = {}) => api.get(`/events/${eventId}/attendees`, { params }).then(r => r.data),
  sales: (eventId) => api.get(`/events/${eventId}/sales`).then(r => r.data),
  checkins: (eventId) => api.get(`/events/${eventId}/checkins`).then(r => r.data),
  ackAlert: (eventId, alertId) => api.post(`/events/${eventId}/scan-conflicts/${alertId}/ack`).then(r => r.data),
  gateLinks: (eventId) => api.get(`/events/${eventId}/gate-links`).then(r => r.data),
  createGateLink: (eventId, body) => api.post(`/events/${eventId}/gate-links`, body).then(r => r.data),
  revokeGateLink: (eventId, linkId) => api.delete(`/events/${eventId}/gate-links/${linkId}`).then(r => r.data),
  team: (orgId) => api.get(`/org-groups/${orgId}/members`).then(r => r.data),
  addMember: (orgId, body) => api.post(`/org-groups/${orgId}/team`, body).then(r => r.data),
  changeRole: (orgId, memberId, role) => api.patch(`/org-groups/${orgId}/team/${memberId}`, { role }).then(r => r.data),
  removeMember: (orgId, memberId) => api.delete(`/org-groups/${orgId}/team/${memberId}`).then(r => r.data),
};

// ── organizer applications / admin ────────────────────────────────
export const adminApi = {
  applyAsOrganizer: (collegeId) =>
    api.post('/organizer-applications', { college_id: collegeId }).then(r => r.data),
  myApplications: () => api.get('/organizer-applications/mine').then(r => r.data),
  allApplications: () => api.get('/organizer-applications/all').then(r => r.data),
  pendingApplications: (collegeId) =>
    api.get('/organizer-applications/pending', { params: { college_id: collegeId } }).then(r => r.data),
  approveApplication: (id) => api.post(`/organizer-applications/${id}/approve`).then(r => r.data),
  rejectApplication: (id) => api.post(`/organizer-applications/${id}/reject`).then(r => r.data),
  banOrg: (orgId, body) => api.post(`/org-groups/${orgId}/bans`, body).then(r => r.data),
  flagOrg: (orgId, reason) => api.post(`/org-groups/${orgId}/flags`, { reason }).then(r => r.data),
};

// ── super admin login (email + OTP, no Google) ────────────────────
export const superAuthApi = {
  requestCode: (email) => api.post('/auth/super/request-code', { email }).then(r => r.data),
  verifyCode: (email, code) => api.post('/auth/super/verify-code', { email, code }).then(r => r.data),
  admins: () => api.get('/auth/super/admins').then(r => r.data),
  addAdmin: (email) => api.post('/auth/super/admins', { email }).then(r => r.data),
  removeAdmin: (id) => api.delete(`/auth/super/admins/${id}`).then(r => r.data),
  logout: () => api.post('/auth/super/logout').then(r => r.data),
};

// ── platform-wide (admin surfaces + signup flows) ─────────────────
export const platformApi = {
  colleges: () => api.get('/colleges').then(r => r.data),
  orgGroups: () => api.get('/org-groups').then(r => r.data),
  allSupportTickets: () => api.get('/support-tickets').then(r => r.data),
  auditLog: () => api.get('/audit-log').then(r => r.data),
  stats: (days = 14) => api.get('/platform-stats', { params: { days } }).then(r => r.data),
  // Platform-wide event management: unlike /events, this returns drafts,
  // private and cancelled events too, which are the ones needing action.
  allEvents: (params = {}) => api.get('/super/events', { params }).then(r => r.data),
  updateEvent: (id, patch) => api.patch(`/super/events/${id}`, patch).then(r => r.data),
  scoringConfig: () => api.get('/scoring-config').then(r => r.data),
  setScoringConfig: (key, value) => api.put('/scoring-config', { key, value }).then(r => r.data),

  // admin management
  myRoles: () => api.get('/auth/my-roles').then(r => r.data),
  superAdminStatus: () => api.get('/auth/super-admin/status').then(r => r.data),
  requestSuperAdminCode: () => api.post('/auth/super-admin/request-code').then(r => r.data),
  verifySuperAdminCode: (code) => api.post('/auth/super-admin/verify-code', { code }).then(r => r.data),
  searchUsers: (q) => api.get('/users/search', { params: { q } }).then(r => r.data),
  superAdmins: () => api.get('/super-admins').then(r => r.data),
  addSuperAdmin: (userId) => api.post('/super-admins', { user_id: userId }).then(r => r.data),
  removeSuperAdmin: (userId) => api.delete(`/super-admins/${userId}`).then(r => r.data),
  collegeAdmins: () => api.get('/college-admins/all').then(r => r.data),
  addCollegeAdmin: (userId, collegeId) =>
    api.post('/college-admins', { user_id: userId, college_id: collegeId }).then(r => r.data),
};

// ── support ───────────────────────────────────────────────────────
export const supportApi = {
  create: (body) => api.post('/support-tickets', body).then(r => r.data),
  mine: () => api.get('/support-tickets/mine').then(r => r.data),
  resolve: (id) => api.post(`/support-tickets/${id}/resolve`).then(r => r.data),
  reportTheft: (ticketId) =>
    api.post('/ticket-theft-reports', { ticket_id: ticketId }).then(r => r.data),
};

// ── waitlist ──────────────────────────────────────────────────────
export const waitlistApi = {
  join: (tierId, quantity = 1) =>
    api.post(`/ticket-tiers/${tierId}/waitlist`, { quantity_requested: quantity }).then(r => r.data),
  list: (tierId) => api.get(`/ticket-tiers/${tierId}/waitlist`).then(r => r.data),
};
