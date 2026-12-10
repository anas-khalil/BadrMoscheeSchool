type Env = {
  RESEND_API_KEY: string;
  FIREBASE_PROJECT_ID: string;
  ADMIN_UIDS: string;
  FIREBASE_SERVICE_ACCOUNT_JSON: string;
  ALLOWED_ORIGIN: string;
  ASSIGNMENT_FILES: R2Bucket;
  ATTACHMENT_EMAIL_LINK_SECRET: string;
  ATTACHMENT_EMAIL_LINK_BASE_URL: string;
};

type FsValue = { stringValue?: string; booleanValue?: boolean; integerValue?: string; timestampValue?: string; arrayValue?: { values?: FsValue[] }; mapValue?: { fields?: Record<string, FsValue> } };
type FsDoc = { name: string; fields?: Record<string, FsValue> };

const jsonHeaders = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Expose-Headers': 'Content-Disposition'
};

function response(body: unknown, status: number, origin: string) {
  return new Response(JSON.stringify(body), { status, headers: { ...jsonHeaders, 'Access-Control-Allow-Origin': origin } });
}

function b64url(bytes: Uint8Array) {
  let s = '';
  bytes.forEach((b) => { s += String.fromCharCode(b); });
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function unb64(value: string) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
  const binary = atob(normalized);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

function jsonPart<T>(value: string): T {
  return JSON.parse(new TextDecoder().decode(unb64(value))) as T;
}

function str(doc: FsDoc | undefined, key: string) {
  return doc?.fields?.[key]?.stringValue;
}

function docId(doc: FsDoc) {
  return doc.name.split('/').pop() || '';
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] || c));
}

const EMAIL_ATTACHMENT_LINK_TTL_SECONDS = 14 * 24 * 60 * 60;
type EmailAttachmentLinkPayload = { uid: string; assignmentId: string; attachmentId: string; exp: number };

async function emailAttachmentSigningKey(env: Env, usages: KeyUsage[]) {
  if (!env.ATTACHMENT_EMAIL_LINK_SECRET || env.ATTACHMENT_EMAIL_LINK_SECRET.length < 32) {
    throw new Error('ATTACHMENT_EMAIL_LINK_SECRET must contain at least 32 characters');
  }
  return crypto.subtle.importKey('raw', new TextEncoder().encode(env.ATTACHMENT_EMAIL_LINK_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, usages);
}

async function createEmailAttachmentToken(env: Env, payload: EmailAttachmentLinkPayload) {
  const encodedPayload = b64url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await emailAttachmentSigningKey(env, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(encodedPayload));
  return encodedPayload + '.' + b64url(new Uint8Array(signature));
}

async function verifyEmailAttachmentToken(env: Env, token: string): Promise<EmailAttachmentLinkPayload | null> {
  try {
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const key = await emailAttachmentSigningKey(env, ['verify']);
    const valid = await crypto.subtle.verify('HMAC', key, unb64(parts[1]), new TextEncoder().encode(parts[0]));
    if (!valid) return null;
    const payload = JSON.parse(new TextDecoder().decode(unb64(parts[0]))) as EmailAttachmentLinkPayload;
    if (!payload.uid || !payload.assignmentId || !payload.attachmentId || !Number.isInteger(payload.exp) || payload.exp <= Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}


async function googleToken(env: Env) {
  const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON) as { client_email: string; private_key: string };
  const clean = sa.private_key.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, '');
  const key = await crypto.subtle.importKey('pkcs8', Uint8Array.from(atob(clean), (c) => c.charCodeAt(0)), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(new TextEncoder().encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const body = b64url(new TextEncoder().encode(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600
  })));
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(head + '.' + body));
  const assertion = head + '.' + body + '.' + b64url(new Uint8Array(signature));
  const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion })
  });
  if (!tokenResponse.ok) throw new Error('Google OAuth token request failed');
  return (await tokenResponse.json() as { access_token: string }).access_token;
}

async function firestore(env: Env, path: string, init?: RequestInit) {
  const token = await googleToken(env);
  const response = await fetch('https://firestore.googleapis.com/v1/projects/' + env.FIREBASE_PROJECT_ID + '/databases/(default)/documents/' + path, {
    ...(init || {}),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...((init || {}).headers || {}) }
  });
  if (!response.ok) throw new Error('Firestore request failed: ' + response.status);
  return response;
}

async function listCollection(env: Env, collection: string) {
  const response = await firestore(env, collection + '?pageSize=100');
  return (await response.json() as { documents?: FsDoc[] }).documents || [];
}

async function getDoc(env: Env, collection: string, id: string) {
  try {
    const response = await firestore(env, collection + '/' + encodeURIComponent(id));
    return await response.json() as FsDoc;
  } catch {
    return null;
  }
}

async function removeDoc(env: Env, name: string) {
  const token = await googleToken(env);
  await fetch('https://firestore.googleapis.com/v1/' + name, { method: 'DELETE', headers: { Authorization: 'Bearer ' + token } });
}

function emailCopy(locale: 'en' | 'de' | 'ar', type: string, name: string, details: string) {
  const subjects: Record<'en' | 'de' | 'ar', Record<string, string>> = {
    en: {
      'parent-approved': 'Your Badr Mosque School account has been approved',
      'teacher-approved': 'Your Badr Mosque School teacher account has been approved',
      'student-level-assigned': 'Your child has been assigned a school level',
      'student-group-assigned': 'Your child has been assigned to a group',
      'teacher-group-assigned': 'You have been assigned to a group',
      'teacher-group-removed': 'You have been removed from a group',
      'assignment-parent': 'A new assignment was given to your child',
      'calendar-announcement': 'New school announcement',
      'message': 'You have new messages',
      'new-registration': 'New registration awaiting approval'
    },
    de: {
      'parent-approved': 'Ihr Konto bei der Badr Moschee Schule wurde genehmigt',
      'teacher-approved': 'Ihr Lehrerkonto bei der Badr Moschee Schule wurde genehmigt',
      'student-level-assigned': 'Das Niveau Ihres Kindes wurde festgelegt',
      'student-group-assigned': 'Ihr Kind wurde einer Lerngruppe zugewiesen',
      'teacher-group-assigned': 'Sie wurden einer Lerngruppe zugewiesen',
      'teacher-group-removed': 'Sie wurden aus einer Lerngruppe entfernt',
      'assignment-parent': 'Eine neue Aufgabe wurde Ihrem Kind zugewiesen',
      'calendar-announcement': 'Neue Schulankündigung',
      'message': 'Sie haben neue Nachrichten',
      'new-registration': 'Neue Registrierung wartet auf Genehmigung'
    },
    ar: {
      'parent-approved': 'تمت الموافقة على حسابك في المدرسة العربية بمسجد بدر',
      'teacher-approved': 'تمت الموافقة على حساب المعلم في المدرسة العربية بمسجد بدر',
      'student-level-assigned': 'تم تحديد مستوى طفلك في المدرسة العربية بمسجد بدر',
      'student-group-assigned': 'تم تسجيل طفلك في مجموعة دراسية',
      'teacher-group-assigned': 'تم تعيينك في مجموعة دراسية',
      'teacher-group-removed': 'تمت إزالتك من مجموعة دراسية',
      'assignment-parent': 'تم إسناد واجب جديد لطفلك',
      'calendar-announcement': 'إعلان جديد من المدرسة',
      'message': 'لديك رسائل جديدة',
      'new-registration': 'تسجيل جديد يحتاج إلى موافقة'
    }
  };
  const greeting = locale === 'ar' ? 'مرحباً ' : locale === 'de' ? 'Hallo ' : 'Hello ';
  return {
    subject: subjects[locale][type] || 'Badr Mosque School notification',
    body: greeting + name + ',\n\n' + details + '\n\nBadr Mosque School'
  };
}

async function sendEmail(env: Env, email: string, name: string, locale: 'en' | 'de' | 'ar', type: string, details: string, attachmentLinks: Array<{ name: string; url: string }> = []) {
  const copy = emailCopy(locale, type, name, details);
  const attachmentHeading = locale === 'ar' ? 'المرفقات (روابط آمنة صالحة لمدة 14 يومًا)' : locale === 'de' ? 'Anhänge (sichere Links, 14 Tage gültig)' : 'Attachments (secure links, valid for 14 days)';
  const attachmentHtml = attachmentLinks.length
    ? '<h3>' + escapeHtml(attachmentHeading) + '</h3><ul>' + attachmentLinks.map((item) => '<li><a href="' + escapeHtml(item.url) + '">' + escapeHtml(item.name) + '</a></li>').join('') + '</ul>'
    : '';
  const attachmentText = attachmentLinks.length
    ? '\n\n' + attachmentHeading + ':\n' + attachmentLinks.map((item) => item.name + ': ' + item.url).join('\n')
    : '';
  const html = '<!doctype html><html lang="' + locale + '" dir="' + (locale === 'ar' ? 'rtl' : 'ltr') + '"><body style="font-family:Arial,sans-serif;line-height:1.6;max-width:640px;margin:40px auto;padding:24px"><h2>' +
    escapeHtml(copy.subject) + '</h2><p>' + escapeHtml(copy.body).replace(/\n/g, '<br>') +
    '</p>' + attachmentHtml + '<p><a href="https://badrschule.com">Badr Mosque School</a></p></body></html>';
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'Badr Mosque School <admin@badrschule.com>',
      reply_to: 'admin@badrschule.com',
      to: [email],
      subject: copy.subject,
      html,
      text: copy.body + attachmentText
    })
  });
  if (!response.ok) throw new Error(await response.text());
}

async function processQueue(env: Env) {
  const [notifications, userDocs] = await Promise.all([
    listCollection(env, 'emailNotifications'),
    listCollection(env, 'users')
  ]);
  const users = new Map(userDocs.map((doc) => [docId(doc), doc]));
  const now = Date.now();
  const pending = notifications.filter((doc) => {
    const sendAfter = str(doc, 'sendAfter');
    return !sendAfter || new Date(sendAfter).getTime() <= now;
  }).slice(0, 100);

  const messages = new Map<string, FsDoc[]>();
  for (const notification of pending.filter((doc) => str(doc, 'type') === 'message')) {
    const target = str(notification, 'targetUserId') || '';
    if (!messages.has(target)) messages.set(target, []);
    messages.get(target)!.push(notification);
  }

  for (const [targetId, batch] of messages) {
    try {
      const target = users.get(targetId);
      const email = str(target, 'email');
      if (!email) throw new Error('Message target has no email');
      const name = str(target, 'name') || email;
      const locale = (str(target, 'language') || 'en') as 'en' | 'de' | 'ar';
      const parts: string[] = [];
      for (const item of batch) {
        const message = str(item, 'messageId') ? await getDoc(env, 'messages', str(item, 'messageId')!) : null;
        if (message) parts.push((str(message, 'senderName') || 'School') + ': ' + (str(message, 'text') || ''));
      }
      if (parts.length) await sendEmail(env, email, name, locale, 'message', parts.join('\n\n'));
      for (const item of batch) await removeDoc(env, item.name);
    } catch (error) {
      console.error('Message notification failed', error);
    }
  }

  for (const notification of pending.filter((doc) => str(doc, 'type') !== 'message')) {
    try {
      const type = str(notification, 'type') || '';
      const targetId = str(notification, 'targetUserId');
      if (type === 'calendar-announcement') {
        const event = str(notification, 'eventId') ? await getDoc(env, 'calendarEvents', str(notification, 'eventId')!) : null;
        const title = str(event || undefined, 'title') || 'School event';
        const date = str(event || undefined, 'date') || '';
        for (const target of users.values()) {
          const email = str(target, 'email');
          if (!email || str(target, 'status') !== 'active') continue;
          const name = str(target, 'name') || email;
          const locale = (str(target, 'language') || 'en') as 'en' | 'de' | 'ar';
          const details = locale === 'ar' ? 'فعالية جديدة: ' + title + (date ? '\nالتاريخ: ' + date : '') : locale === 'de' ? 'Neue Veranstaltung: ' + title + (date ? '\nDatum: ' + date : '') : 'New event: ' + title + (date ? '\nDate: ' + date : '');
          await sendEmail(env, email, name, locale, type, details);
        }
      } else if (type === 'new-registration') {
        const actor = users.get(str(notification, 'actorUserId') || '');
        const actorName = str(actor, 'name') || 'New user';
        const actorEmail = str(actor, 'email') || '';
        const actorRole = str(notification, 'actorRole') || str(actor, 'role') || 'user';
        for (const target of users.values()) {
          if (str(target, 'role') !== 'admin' || str(target, 'status') !== 'active') continue;
          const email = str(target, 'email');
          if (!email) continue;
          const name = str(target, 'name') || email;
          const locale = (str(target, 'language') || 'en') as 'en' | 'de' | 'ar';
          const details = locale === 'ar' ? 'يوجد تسجيل جديد يحتاج إلى الموافقة.\nالاسم: ' + actorName + '\nالبريد: ' + actorEmail + '\nالنوع: ' + actorRole : locale === 'de' ? 'Eine neue Registrierung wartet auf Ihre Genehmigung.\nName: ' + actorName + '\nE-Mail: ' + actorEmail + '\nTyp: ' + actorRole : 'A new registration is waiting for approval.\nName: ' + actorName + '\nEmail: ' + actorEmail + '\nRole: ' + actorRole;
          await sendEmail(env, email, name, locale, type, details);
        }
      } else if (targetId) {
        const target = users.get(targetId);
        const email = str(target, 'email');
        if (!email) throw new Error('Notification target has no email');
        const name = str(target, 'name') || email;
        const locale = (str(target, 'language') || 'en') as 'en' | 'de' | 'ar';
        let details = '';
        if (type === 'parent-approved') details = locale === 'ar' ? 'تمت الموافقة على حسابك ويمكنك الآن تسجيل الدخول.' : locale === 'de' ? 'Ihr Konto wurde genehmigt. Sie können sich jetzt anmelden.' : 'Your account has been approved. You can now sign in.';
        if (type === 'teacher-approved') details = locale === 'ar' ? 'تمت الموافقة على حساب المعلم ويمكنك الآن تسجيل الدخول.' : locale === 'de' ? 'Ihr Lehrerkonto wurde genehmigt. Sie können sich jetzt anmelden.' : 'Your teacher account has been approved. You can now sign in.';
        if (type === 'student-level-assigned') details = 'Subject: ' + (str(notification, 'subject') || '') + '\nLevel: ' + (str(notification, 'level') || '');
        if (type === 'student-group-assigned') details = 'Group: ' + (str(notification, 'groupId') || '');
        if (type === 'teacher-group-assigned') details = 'You have been assigned to group ' + (str(notification, 'groupId') || '') + '.';
        if (type === 'teacher-group-removed') details = 'You have been removed from group ' + (str(notification, 'groupId') || '') + '.';
        if (type === 'assignment-parent') {
          const assignment = str(notification, 'assignmentId') ? await getDoc(env, 'assignments', str(notification, 'assignmentId')!) : null;
          const student = str(notification, 'studentId') ? await getDoc(env, 'students', str(notification, 'studentId')!) : null;
          details = 'Child: ' + (str(student || undefined, 'name') || '') + (str(assignment || undefined, 'title') ? '\nAssignment: ' + str(assignment || undefined, 'title') : '') + '\nAssignment description (Arabic): ' + (str(assignment || undefined, 'descriptionAr') || '') + '\nAssignment description (German): ' + (str(assignment || undefined, 'descriptionDe') || str(assignment || undefined, 'description') || '') + '\nDue date: ' + (str(assignment || undefined, 'dueDate') || '');
        }
        let attachmentLinks: Array<{ name: string; url: string }> = [];
        if (type === 'assignment-parent' && str(notification, 'assignmentId') && targetId) {
          const assignmentId = str(notification, 'assignmentId')!;
          const assignment = await getDoc(env, 'assignments', assignmentId);
          const attachments = fsAttachments(assignment);
          attachmentLinks = await Promise.all(attachments.map(async (attachment) => {
            const token = await createEmailAttachmentToken(env, {
              uid: targetId,
              assignmentId,
              attachmentId: attachment.id,
              exp: Math.floor(Date.now() / 1000) + EMAIL_ATTACHMENT_LINK_TTL_SECONDS
            });
            const baseUrl = env.ATTACHMENT_EMAIL_LINK_BASE_URL.replace(/\/+$/, '');
            return { name: attachment.name, url: baseUrl + '/email/assignment-attachment?token=' + encodeURIComponent(token) };
          }));
        }
        await sendEmail(env, email, name, locale, type, details, attachmentLinks);
      }
      await removeDoc(env, notification.name);
    } catch (error) {
      console.error('Notification failed', error);
    }
  }
}

function base64TokenParts(token: string) {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  return { header: jsonPart<{ kid?: string; alg?: string }>(parts[0]), payload: jsonPart<{ user_id?: string; sub?: string; aud?: string; iss?: string; exp?: number }>(parts[1]), parts };
}

async function verifyFirebaseIdToken(token: string, env: Env) {
  const parsed = base64TokenParts(token);
  if (!parsed || parsed.header.alg !== 'RS256' || !parsed.header.kid || !parsed.payload.sub || parsed.payload.sub !== parsed.payload.user_id || parsed.payload.aud !== env.FIREBASE_PROJECT_ID || parsed.payload.iss !== 'https://securetoken.google.com/' + env.FIREBASE_PROJECT_ID || !parsed.payload.exp || parsed.payload.exp <= Math.floor(Date.now() / 1000)) return null;
  const jwkResponse = await fetch('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com');
  if (!jwkResponse.ok) return null;
  const jwks = await jwkResponse.json() as { keys: JsonWebKey[] };
  const key = jwks.keys.find((item) => (item as JsonWebKey & { kid?: string }).kid === parsed.header.kid);
  if (!key) return null;
  const cryptoKey = await crypto.subtle.importKey('jwk', key, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', cryptoKey, unb64(parsed.parts[2]), new TextEncoder().encode(parsed.parts[0] + '.' + parsed.parts[1]));
  return valid ? parsed.payload.sub : null;
}


type AssignmentAttachmentMeta = { id: string; name: string; size: number; contentType: string; objectKey: string; uploadedAt: string; uploadedBy: string };
const allowedFileTypes: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.jpg': 'image/jpeg',
  '.png': 'image/png'
};
function fsString(value: FsValue | undefined) { return value?.stringValue || ''; }
function fsStrings(doc: FsDoc | null, key: string) { return (doc?.fields?.[key]?.arrayValue?.values || []).map((value) => fsString(value)).filter(Boolean); }
function fsAttachments(doc: FsDoc | null): AssignmentAttachmentMeta[] {
  return (doc?.fields?.attachments?.arrayValue?.values || []).flatMap((value) => {
    const fields = value.mapValue?.fields;
    if (!fields) return [];
    const item = { id: fsString(fields.id), name: fsString(fields.name), size: Number(fields.size?.integerValue || 0), contentType: fsString(fields.contentType), objectKey: fsString(fields.objectKey), uploadedAt: fsString(fields.uploadedAt), uploadedBy: fsString(fields.uploadedBy) };
    return item.id && item.objectKey ? [item] : [];
  });
}
function encodeAttachments(items: AssignmentAttachmentMeta[]) {
  return { arrayValue: { values: items.map((item) => ({ mapValue: { fields: {
    id: { stringValue: item.id }, name: { stringValue: item.name }, size: { integerValue: String(item.size) },
    contentType: { stringValue: item.contentType }, objectKey: { stringValue: item.objectKey },
    uploadedAt: { stringValue: item.uploadedAt }, uploadedBy: { stringValue: item.uploadedBy }
  } } })) } };
}
async function saveAttachments(env: Env, assignmentId: string, items: AssignmentAttachmentMeta[]) {
  const token = await googleToken(env);
  const url = 'https://firestore.googleapis.com/v1/projects/' + env.FIREBASE_PROJECT_ID + '/databases/(default)/documents/assignments/' + encodeURIComponent(assignmentId) + '?updateMask.fieldPaths=attachments';
  const result = await fetch(url, { method: 'PATCH', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ fields: { attachments: encodeAttachments(items) } }) });
  if (!result.ok) throw new Error('Could not update assignment attachment metadata');
}
async function activeUser(env: Env, uid: string) {
  const user = await getDoc(env, 'users', uid);
  if (!user || str(user, 'status') !== 'active') return null;
  return user;
}
async function canAccessAssignment(env: Env, uid: string, user: FsDoc, assignment: FsDoc, action: 'read' | 'write' | 'delete') {
  const role = str(user, 'role');
  if (role === 'admin') return true;
  const groupId = str(assignment, 'groupId');
  if (!groupId) return false;
  const group = await getDoc(env, 'groups', groupId);
  if (!group) return false;
  if (role === 'teacher') return fsStrings(user, 'assignedGroupIds').includes(groupId) && (action === 'read' || str(assignment, 'teacherId') === uid);
  if (role === 'parent' && action === 'read') {
    const children = fsStrings(user, 'linkedChildIds');
    return children.some((childId) => fsStrings(group, 'studentIds').includes(childId));
  }
  return false;
}
function validFileSignature(extension: string, bytes: Uint8Array) {
  if (extension === '.pdf') return new TextDecoder().decode(bytes.slice(0, 5)) === '%PDF-';
  if (extension === '.jpg') return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (extension === '.png') return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  if (extension === '.docx' || extension === '.xlsx') return bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
  return false;
}
function safeFileName(name: string) { return name.replace(/[\/\\"]/g, '_').slice(0, 180) || 'attachment'; }
async function handleAssignmentFiles(request: Request, env: Env, uid: string, origin: string) {
  const url = new URL(request.url);
  const match = url.pathname.match(/^\/api\/assignments\/([^/]+)(?:\/attachments(?:\/([^/]+))?)?$/);
  if (!match) return response({ error: 'Not found' }, 404, origin);
  const assignmentId = decodeURIComponent(match[1]);
  const attachmentId = match[2] ? decodeURIComponent(match[2]) : '';
  const assignment = await getDoc(env, 'assignments', assignmentId);
  if (!assignment) return response({ error: 'Assignment not found' }, 404, origin);
  const user = await activeUser(env, uid);
  if (!user) return response({ error: 'Active account required' }, 403, origin);
  const isAssignmentRoute = url.pathname === '/api/assignments/' + match[1];
  if (isAssignmentRoute && request.method === 'DELETE') {
    if (!await canAccessAssignment(env, uid, user, assignment, 'delete')) return response({ error: 'Forbidden' }, 403, origin);
    const attachments = fsAttachments(assignment);
    await Promise.all(attachments.map((item) => env.ASSIGNMENT_FILES.delete(item.objectKey)));
    await firestore(env, 'assignments/' + encodeURIComponent(assignmentId), { method: 'DELETE' });
    return response({ ok: true }, 200, origin);
  }
  if (!attachmentId && request.method === 'POST') {
    if (!await canAccessAssignment(env, uid, user, assignment, 'write')) return response({ error: 'Forbidden' }, 403, origin);
    const current = fsAttachments(assignment);
    if (current.length >= 5) return response({ error: 'Maximum of five attachments per assignment' }, 400, origin);
    const form = await request.formData();
    const file = form.get('file');
    if (!(file instanceof File)) return response({ error: 'A file is required' }, 400, origin);
    if (file.size <= 0 || file.size > 10 * 1024 * 1024) return response({ error: 'Each file must be no larger than 10 MB' }, 400, origin);
    const name = safeFileName(file.name);
    const extension = name.toLowerCase().slice(name.lastIndexOf('.'));
    const expectedType = allowedFileTypes[extension];
    if (!expectedType || file.type !== expectedType) return response({ error: 'Unsupported file type' }, 400, origin);
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!validFileSignature(extension, bytes)) return response({ error: 'The file content does not match its extension' }, 400, origin);
    const id = crypto.randomUUID();
    const objectKey = 'assignments/' + assignmentId + '/' + id;
    await env.ASSIGNMENT_FILES.put(objectKey, bytes, { httpMetadata: { contentType: expectedType } });
    const next = [...current, { id, name, size: file.size, contentType: expectedType, objectKey, uploadedAt: new Date().toISOString(), uploadedBy: uid }];
    try { await saveAttachments(env, assignmentId, next); }
    catch (error) { await env.ASSIGNMENT_FILES.delete(objectKey); throw error; }
    return response({ ok: true, attachment: { id, name, size: file.size, contentType: expectedType, uploadedAt: new Date().toISOString() } }, 201, origin);
  }
  if (attachmentId) {
    const attachments = fsAttachments(assignment);
    const attachment = attachments.find((item) => item.id === attachmentId);
    if (!attachment) return response({ error: 'Attachment not found' }, 404, origin);
    if (request.method === 'GET') {
      if (!await canAccessAssignment(env, uid, user, assignment, 'read')) return response({ error: 'Forbidden' }, 403, origin);
      const object = await env.ASSIGNMENT_FILES.get(attachment.objectKey);
      if (!object) return response({ error: 'File not found' }, 404, origin);
      return new Response(object.body, { status: 200, headers: {
        'Access-Control-Allow-Origin': origin, 'Access-Control-Expose-Headers': 'Content-Disposition',
        'Content-Type': attachment.contentType, 'Content-Length': String(attachment.size),
        'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(attachment.name),
        'Cache-Control': 'private, no-store'
      } });
    }
    if (request.method === 'DELETE') {
      if (!await canAccessAssignment(env, uid, user, assignment, 'write')) return response({ error: 'Forbidden' }, 403, origin);
      await env.ASSIGNMENT_FILES.delete(attachment.objectKey);
      await saveAttachments(env, assignmentId, attachments.filter((item) => item.id !== attachmentId));
      return response({ ok: true }, 200, origin);
    }
  }
  return response({ error: 'Method not allowed' }, 405, origin);
}

async function handleEmailAttachmentLink(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const payload = await verifyEmailAttachmentToken(env, url.searchParams.get('token') || '');
  const headers = { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' };
  if (!payload) return new Response('This download link is invalid or has expired.', { status: 403, headers });
  const [assignment, user] = await Promise.all([
    getDoc(env, 'assignments', payload.assignmentId),
    activeUser(env, payload.uid)
  ]);
  if (!assignment || !user || str(user, 'role') !== 'parent' || !await canAccessAssignment(env, payload.uid, user, assignment, 'read')) {
    return new Response('You are no longer authorized to access this attachment.', { status: 403, headers });
  }
  const attachment = fsAttachments(assignment).find((item) => item.id === payload.attachmentId);
  if (!attachment) return new Response('Attachment not found.', { status: 404, headers });
  const object = await env.ASSIGNMENT_FILES.get(attachment.objectKey);
  if (!object) return new Response('File not found.', { status: 404, headers });
  return new Response(object.body, { status: 200, headers: {
    'Content-Type': attachment.contentType,
    'Content-Length': String(attachment.size),
    'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(attachment.name),
    'Cache-Control': 'private, no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff'
  } });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = env.ALLOWED_ORIGIN || '*';
    if (request.method === 'OPTIONS') return new Response(null, { headers: { ...jsonHeaders, 'Access-Control-Allow-Origin': origin } });
    const url = new URL(request.url);
    if (url.pathname === '/email/assignment-attachment' && request.method === 'GET') {
      try { return await handleEmailAttachmentLink(request, env); }
      catch (error) {
        console.error('Email attachment download failed', error);
        return new Response('Unable to download this attachment.', { status: 500, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' } });
      }
    }
    if (url.pathname.startsWith('/api/assignments/')) {
      const token = (request.headers.get('Authorization') || '').replace(/^Bearer /, '');
      const uid = token ? await verifyFirebaseIdToken(token, env).catch(() => null) : null;
      if (!uid) return response({ error: 'Authentication required' }, 401, origin);
      try { return await handleAssignmentFiles(request, env, uid, origin); }
      catch (error) { console.error('Assignment file operation failed', error); return response({ error: 'Assignment file operation failed' }, 500, origin); }
    }
    if (request.method !== 'POST') return response({ error: 'Method not allowed' }, 405, origin);
    const token = (request.headers.get('Authorization') || '').replace(/^Bearer /, '');
    const uid = token ? await verifyFirebaseIdToken(token, env).catch(() => null) : null;
    if (!uid || !env.ADMIN_UIDS.split(',').map((x) => x.trim()).includes(uid)) return response({ error: 'Forbidden' }, 403, origin);
    const payload = await request.json() as { type?: string; recipientEmail?: string; recipientName?: string; locale?: 'en' | 'de' | 'ar' };
    if (payload.type !== 'parent-approved' || !payload.recipientEmail || !payload.recipientName) return response({ error: 'Invalid request' }, 400, origin);
    await sendEmail(env, payload.recipientEmail, payload.recipientName, payload.locale || 'en', 'parent-approved', payload.locale === 'ar' ? 'تمت الموافقة على حسابك ويمكنك الآن تسجيل الدخول.' : payload.locale === 'de' ? 'Ihr Konto wurde genehmigt. Sie können sich jetzt anmelden.' : 'Your account has been approved. You can now sign in.');
    return response({ ok: true }, 200, origin);
  },

  async scheduled(_controller: ScheduledController, env: Env) {
    await processQueue(env);
  }
};
