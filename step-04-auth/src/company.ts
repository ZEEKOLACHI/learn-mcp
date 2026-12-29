// Companies (tenants) and who belongs to them. These are the only questions the
// sign-in rules ask about membership, so they live together in one small file.

export type Membership = { organizationId: string; name: string; role: string };

// Always read fresh from the database, so a person who was removed loses access.
export async function listMemberships(db: D1Database, userId: string): Promise<Membership[]> {
	const { results } = await db
		.prepare(
			`SELECT member.organizationId, organization.name, member.role
			 FROM member JOIN organization ON organization.id = member.organizationId
			 WHERE member.userId = ? ORDER BY member.createdAt, member.id`,
		)
		.bind(userId)
		.all<Membership>();
	return results;
}

export type Member = { name: string; email: string; role: string };

/** One page of a company's people, oldest members first. */
export async function listMembers(db: D1Database, organizationId: string, limit: number, offset: number) {
	const { results } = await db
		.prepare(
			`SELECT user.name, user.email, member.role
			 FROM member JOIN user ON user.id = member.userId
			 WHERE member.organizationId = ? ORDER BY member.createdAt, member.id LIMIT ? OFFSET ?`,
		)
		// One more than asked for shows whether there is another page.
		.bind(organizationId, limit + 1, offset)
		.all<Member>();
	return { members: results.slice(0, limit), hasMore: results.length > limit };
}

export async function findMembership(db: D1Database, userId: string, organizationId: string) {
	const memberships = await listMemberships(db, userId);
	return memberships.find((membership) => membership.organizationId === organizationId);
}

// batch() saves the company and its first admin together, or saves neither.
async function createCompany(db: D1Database, userId: string, slug: string) {
	const organizationId = crypto.randomUUID();
	const now = new Date().toISOString();
	const user = await db
		.prepare(`SELECT name FROM user WHERE id = ?`)
		.bind(userId)
		.first<{ name: string }>();
	await db.batch([
		db
			.prepare(`INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`)
			.bind(organizationId, `${user?.name || "My"} (personal company)`, slug, now),
		db
			.prepare(
				`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'admin', ?)`,
			)
			.bind(crypto.randomUUID(), organizationId, userId, now),
	]);
	return organizationId;
}

// Gives a person a company of their own when they belong to none, which is the
// case at their first sign-in. Returns the company to start the session with.
export async function ensureCompany(db: D1Database, userId: string): Promise<string> {
	const [first] = await listMemberships(db, userId);
	if (first) return first.organizationId;
	try {
		return await createCompany(db, userId, `personal-${userId}`);
	} catch (error) {
		// The slug is unique. It can be taken because a second sign-in at the same
		// moment won the race, and then that company is the right one to use.
		const [winner] = await listMemberships(db, userId);
		if (winner) return winner.organizationId;
		const taken = await db
			.prepare(`SELECT id FROM organization WHERE slug = ?`)
			.bind(`personal-${userId}`)
			.first();
		if (!taken) throw error;
		// Or it is taken by a company this person was removed from. They must not get
		// back into that one, so they start a new, empty one.
		return createCompany(db, userId, `personal-${crypto.randomUUID()}`);
	}
}
