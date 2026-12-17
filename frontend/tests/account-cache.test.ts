import assert from 'node:assert/strict';
import test from 'node:test';
import { effectScope, nextTick } from 'vue';
import { useAuth } from '../src/composables/useAuth.js';
import { useProfile } from '../src/composables/useProfile.js';
import { useTags } from '../src/composables/useTags.js';
import { profileApi, tagApi } from '../src/api/client.js';
import { queryClient } from '../src/lib/queryClient.js';

test('account switch clears actual composables and discards late queries/mutations', async () => {
	const scope = effectScope();
	const auth = useAuth();
	auth.user.value = { id: 'A', username: 'A' };
	const profileA = {
		id: 'A',
		displayName: 'private-A',
		hasAvatar: false,
		aiKey: { configured: false, masked: null },
	} as any;
	const originals = {
		get: profileApi.get,
		update: profileApi.update,
		list: tagApi.list,
		create: tagApi.create,
	};
	let finishUpdate!: (v: any) => void;
	let finishCreate!: (v: any) => void;
	let finishFetch!: (v: any) => void;
	profileApi.get = async () => profileA;
	tagApi.list = async () => [{ id: 'a-tag', name: 'private-A', color: '#000000' }];
	profileApi.update = () =>
		new Promise((r) => {
			finishUpdate = r;
		});
	tagApi.create = () =>
		new Promise((r) => {
			finishCreate = r;
		});
	const { profile, tags } = scope.run(() => ({ profile: useProfile(), tags: useTags() }))!;
	const peer = scope.run(() => useProfile())!;
	try {
		await Promise.all([profile.fetchProfile(), tags.fetchTags()]);
		await nextTick();
		assert.equal(profile.profile.value?.displayName, 'private-A');
		assert.equal(peer.profile.value?.displayName, 'private-A');
		const update = profile.updateProfile({ displayName: 'late-A' });
		const create = tags.createTag({ name: 'late-A', color: '#000000' });
		await new Promise((r) => setTimeout(r, 0));
		profileApi.get = () =>
			new Promise((r) => {
				finishFetch = r;
			});
		const fetch = profile.fetchProfile();
		await new Promise((r) => setTimeout(r, 0));
		auth.markLoggedOut();
		profile.reset();
		tags.reset();
		await nextTick();
		assert.equal(profile.profile.value, null);
		assert.deepEqual(tags.tags.value, []);
		auth.user.value = { id: 'B', username: 'B' };
		await nextTick();
		finishUpdate({ ...profileA, displayName: 'late-A' });
		finishCreate({ id: 'late', name: 'late-A', color: '#000000' });
		finishFetch(profileA);
		await Promise.allSettled([update, create, fetch]);
		await nextTick();
		assert.equal(profile.profile.value, null);
		assert.deepEqual(tags.tags.value, []);
		assert.equal(
			queryClient
				.getQueriesData({ queryKey: ['profile', 'A'] })
				.every(([, val]) => val === undefined),
			true,
		);
		profileApi.get = async () => ({ ...profileA, id: 'B', displayName: 'public-B' });
		await profile.fetchProfile();
		await nextTick();
		assert.equal(peer.profile.value?.displayName, 'public-B');
		profile.reset();
		await nextTick();
		assert.equal(peer.profile.value, null);
		await peer.fetchProfile();
		await nextTick();
		assert.equal(profile.profile.value?.displayName, 'public-B');
	} finally {
		profileApi.get = originals.get;
		profileApi.update = originals.update;
		tagApi.list = originals.list;
		tagApi.create = originals.create;
		scope.stop();
		queryClient.clear();
		auth.markLoggedOut();
	}
});
