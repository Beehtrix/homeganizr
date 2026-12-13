package main

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// A request that was identified before its session ended cannot finish after
// it (docs/tenancy.md, "Signing out everywhere else": the last statement of
// every household transaction opened for a session checks that session).
// Each test holds one request between its identification and its commit on a
// lock the test owns, proves by the database that the request is waiting,
// ends the session the real way, and lets the request go.

// waitForALockWait waits until n statements of the app's database are waiting
// for a lock, with a deadline: the proof that a request is held where the test
// says, instead of a pause that hopes it is.
func (s appStack) waitForALockWait(t *testing.T, n int) {
	t.Helper()
	require.Eventually(t, func() bool {
		var waiting int
		err := s.superuser.QueryRow(t.Context(), `SELECT count(*) FROM pg_stat_activity
			WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`).Scan(&waiting)
		return err == nil && waiting >= n
	}, 10*time.Second, 5*time.Millisecond, "%d statements never waited for a lock", n)
}

// holdMemberRow holds the member's row against writers that count or create
// things for them (FOR NO KEY UPDATE) until the returned release.
func (s appStack) holdMemberRow(t *testing.T, email string) (release func()) {
	t.Helper()
	return s.hold(t, `SELECT 1 FROM members WHERE id = (SELECT member_id FROM credentials WHERE email = $1) FOR NO KEY UPDATE`, email)
}

// holdTasksLock holds the household's tasks lock, which every change to its
// tasks waits for.
func (s appStack) holdTasksLock(t *testing.T, email string) (release func()) {
	t.Helper()
	return s.hold(t, `SELECT pg_advisory_xact_lock(hashtextextended('homeganizr.tasks:' || household_id::text, 0)) FROM credentials WHERE email = $1`, email)
}

// holdMembersLock holds the household's members lock, which an invite waits
// for just before it is stored.
func (s appStack) holdMembersLock(t *testing.T, email string) (release func()) {
	t.Helper()
	return s.hold(t, `SELECT pg_advisory_xact_lock(hashtextextended('homeganizr.members:' || household_id::text, 0)) FROM credentials WHERE email = $1`, email)
}

// holdRooms keeps every read of the household's rooms waiting.
func (s appStack) holdRooms(t *testing.T) (release func()) {
	t.Helper()
	return s.hold(t, `LOCK TABLE rooms IN ACCESS EXCLUSIVE MODE`)
}

func (s appStack) hold(t *testing.T, sql string, args ...any) (release func()) {
	t.Helper()
	tx, err := s.superuser.Begin(t.Context())
	require.NoError(t, err)
	var once sync.Once
	release = func() { once.Do(func() { require.NoError(t, tx.Commit(context.WithoutCancel(t.Context()))) }) }
	t.Cleanup(func() { once.Do(func() { _ = tx.Rollback(context.WithoutCancel(t.Context())) }) })
	_, err = tx.Exec(t.Context(), sql, args...)
	require.NoError(t, err)
	return release
}

// guardSetup is a member on a laptop and a phone, each its own device and
// session, and the phone's device.
func guardSetup(t *testing.T, build func() appStack) (s appStack, hooks *hookedDevices, laptop, phone *browser, phoneDevice uuid.UUID) {
	t.Helper()
	s, hooks = hooked(t, build)
	laptop = s.newMember(t, "ada@example.com")
	phone = newBrowser()
	require.Equal(t, http.StatusOK, s.signInAs(t, phone, "198.51.100.20", "ada@example.com", testPassword).Code)
	s.clock.Advance(time.Minute)
	return s, hooks, laptop, phone, s.deviceIDOf(t, phone)
}

// a request that changes or reads household data as the member.
type guardedRequest struct {
	name string
	// hold makes the request wait where it is, and says how to let it go.
	hold func(t *testing.T, s appStack) (release func())
	send func(t *testing.T, s appStack, b *browser) *httptest.ResponseRecorder
	// untouched: what the request would have changed, still as it was.
	untouched func(t *testing.T, s appStack)
}

func guardedRequests() []guardedRequest {
	return []guardedRequest{
		{
			name: "creating a task",
			hold: func(t *testing.T, s appStack) func() { return s.holdTasksLock(t, "ada@example.com") },
			send: func(t *testing.T, s appStack, b *browser) *httptest.ResponseRecorder {
				return s.asBrowser(t, b, http.MethodPost, "/api/v1/tasks", taskBody(t, "Take out the bins", "noDate", "", nil))
			},
			untouched: func(t *testing.T, s appStack) { assert.Zero(t, s.rows(t, "tasks"), "no task was created") },
		},
		{
			name: "reading the rooms",
			hold: func(t *testing.T, s appStack) func() { return s.holdRooms(t) },
			send: func(t *testing.T, s appStack, b *browser) *httptest.ResponseRecorder {
				return s.asBrowser(t, b, http.MethodGet, "/api/v1/rooms", "")
			},
			untouched: func(t *testing.T, s appStack) {},
		},
		{
			name: "creating an agent token",
			hold: func(t *testing.T, s appStack) func() { return s.holdMemberRow(t, "ada@example.com") },
			send: func(t *testing.T, s appStack, b *browser) *httptest.ResponseRecorder {
				return s.asBrowser(t, b, http.MethodPost, agentTokensPath, withTestPassword(`{"name":"bot","access":"read_write","lifetime_days":365}`))
			},
			untouched: func(t *testing.T, s appStack) { assert.Zero(t, s.rows(t, "agent_tokens"), "no token was created") },
		},
	}
}

// the ways a session ends while a request of it is held, other than signing
// out everywhere else (below).
func guardEnders(phoneDevice uuid.UUID) map[string]func(t *testing.T, s appStack, laptop, phone *browser) {
	return map[string]func(t *testing.T, s appStack, laptop, phone *browser){
		"the member signs out": func(t *testing.T, s appStack, _, phone *browser) {
			require.Equal(t, http.StatusNoContent, s.asBrowser(t, phone, http.MethodDelete, "/api/v1/session", "").Code)
		},
		"the device is removed": func(t *testing.T, s appStack, laptop, _ *browser) {
			require.Equal(t, http.StatusNoContent, s.asBrowser(t, laptop, http.MethodDelete, "/api/v1/devices/"+phoneDevice.String(), "").Code)
		},
	}
}

// A request held between its identification and its commit while its session
// ends answers 401 not_signed_in and changes nothing, for a write, a read and
// the creation of a credential; sent after the session ended it is refused
// the same way; and the one that commits first stays.
func TestARequestHeldWhileItsSessionEndsChangesNothing(t *testing.T) {
	for _, req := range guardedRequests() {
		for endName := range guardEnders(uuid.Nil) {
			if req.name == "creating an agent token" && endName == "the device is removed" {
				// Removing a device takes the member's row exclusively, as the
				// creation of a token does: the two take turns, so a removal
				// cannot end the session while the creation is held in the
				// middle of its work. What the check does for the creation is
				// shown by the other ender and by signing out everywhere else, and
				// the turns are asserted by the test below.
				continue
			}
			t.Run(req.name+" while "+endName, func(t *testing.T) {
				s, _, laptop, phone, phoneDevice := guardSetup(t, func() appStack { return newAppStack(t, proxiedConfig()) })
				end := guardEnders(phoneDevice)[endName]

				release := req.hold(t, s)
				var held *httptest.ResponseRecorder
				var wg sync.WaitGroup
				wg.Go(func() { held = req.send(t, s, phone.copyOf()) })
				s.waitForALockWait(t, 1) // proven held, in the middle of its work
				end(t, s, laptop, phone)
				release()
				wg.Wait()

				requireRefusal(t, held, http.StatusUnauthorized, "not_signed_in")
				assert.NotContains(t, held.Body.String(), "hgz_", "no secret was returned")
				req.untouched(t, s)
				assert.Empty(t, s.logs.AtLevel("ERROR"))
			})
		}
	}
}

// Creating a token holds the member's row from its start to its commit, and
// removing a device takes it exclusively: a removal asked while a creation is
// in the middle of its work waits, the token is created, and the removal then
// ends the session. Were the creation not to hold the row, the removal would
// end the session in the middle of it.
func TestARemovalAskedDuringATokenCreationWaitsForIt(t *testing.T) {
	s, _, laptop, phone, phoneDevice := guardSetup(t, func() appStack { return newAppStack(t, proxiedConfig()) })
	// The creation's transaction reads the tokens after it took the member's row.
	release := s.hold(t, `LOCK TABLE agent_tokens IN ACCESS EXCLUSIVE MODE`)
	var (
		wg      sync.WaitGroup
		created *httptest.ResponseRecorder
		removed *httptest.ResponseRecorder
	)
	wg.Go(func() {
		created = s.asBrowser(t, phone.copyOf(), http.MethodPost, agentTokensPath, withTestPassword(`{"name":"bot","access":"read"}`))
	})
	s.waitForALockWait(t, 1)
	wg.Go(func() {
		removed = s.asBrowser(t, laptop, http.MethodDelete, "/api/v1/devices/"+phoneDevice.String(), "")
	})
	s.waitForALockWait(t, 2) // the removal waits for the creation's hold of the member's row
	release()
	wg.Wait()

	require.Equal(t, http.StatusCreated, created.Code, created.Body.String())
	require.Equal(t, http.StatusNoContent, removed.Code, removed.Body.String())
	assert.Equal(t, 1, s.rows(t, "agent_tokens"), "the creation that came first stays")
	requireRefusal(t, s.asBrowser(t, phone, http.MethodGet, "/api/v1/me", ""), http.StatusUnauthorized, "not_signed_in")
	assert.Empty(t, s.logs.AtLevel("ERROR"))
}

// The same, for signing out everywhere else: the request is held by the
// operation itself, which holds the member's row and devices until it
// commits.
func TestARequestHeldWhileTheMemberSignsOutEverywhereElseChangesNothing(t *testing.T) {
	for _, req := range guardedRequests() {
		if req.name == "reading the rooms" {
			// A read runs on one snapshot taken when its work begins, which here
			// is before the operation commits: it is ordered before it and
			// answers 200, which is correct. The first test covers the read.
			continue
		}
		t.Run(req.name, func(t *testing.T) {
			s, hooks, laptop, phone, _ := guardSetup(t, func() appStack { return newAppStack(t, proxiedConfig()) })
			// The request is made with a copy of the phone's cookies: the phone
			// is one of the sessions the operation ends.
			stolen := phone.copyOf()

			held, release := make(chan struct{}), make(chan struct{})
			hooks.afterCurrent = func() {
				close(held)
				<-release // inside the operation's transaction: it holds the member's row and devices
			}
			var (
				wg     sync.WaitGroup
				ended  *httptest.ResponseRecorder
				answer *httptest.ResponseRecorder
			)
			wg.Go(func() { ended = s.signOutOthers(t, laptop) })
			<-held
			// Creating a token waits for the operation's own locks (the member's
			// row); holding that row here too would block the test itself.
			releaseHold := func() {}
			if req.name != "creating an agent token" {
				releaseHold = req.hold(t, s)
			}
			wg.Go(func() { answer = req.send(t, s, stolen) })
			s.waitForALockWait(t, 1)
			close(release)
			releaseHold()
			wg.Wait()

			require.Equal(t, http.StatusNoContent, ended.Code, ended.Body.String())
			requireRefusal(t, answer, http.StatusUnauthorized, "not_signed_in")
			assert.NotContains(t, answer.Body.String(), "hgz_")
			req.untouched(t, s)
			assert.Empty(t, s.logs.AtLevel("ERROR"))
		})
	}
}

// The reverse order: the request that commits first succeeds, and what it did
// stays when the session ends right after.
func TestARequestThatCommitsBeforeTheSessionEndsSucceeds(t *testing.T) {
	s, _, laptop, phone, _ := guardSetup(t, func() appStack { return newAppStack(t, proxiedConfig()) })
	release := s.holdTasksLock(t, "ada@example.com")
	var (
		wg   sync.WaitGroup
		made *httptest.ResponseRecorder
	)
	wg.Go(func() {
		made = s.asBrowser(t, phone.copyOf(), http.MethodPost, "/api/v1/tasks", taskBody(t, "Take out the bins", "noDate", "", nil))
	})
	s.waitForALockWait(t, 1)
	release()
	wg.Wait()
	require.Equal(t, http.StatusCreated, made.Code, made.Body.String())

	require.Equal(t, http.StatusNoContent, s.signOutOthers(t, laptop).Code)
	assert.Equal(t, 1, s.rows(t, "tasks"), "committed before: it stays")
	requireRefusal(t, s.asBrowser(t, phone, http.MethodPost, "/api/v1/tasks", taskBody(t, "Again", "noDate", "", nil)), http.StatusUnauthorized, "not_signed_in")
	assert.Equal(t, 1, s.rows(t, "tasks"))
}

// An invite is stored and its email handed over only after the last of its
// transactions passes the check: a request held there while the owner's
// session ends sends nothing.
func TestAnInviteHeldWhileTheOwnersSessionEndsStoresAndSendsNothing(t *testing.T) {
	s, _, laptop, phone, phoneDevice := guardSetup(t, func() appStack { return newInviteAppStack(t, proxiedConfig()) })
	release := s.holdMembersLock(t, "ada@example.com")
	var (
		wg   sync.WaitGroup
		sent *httptest.ResponseRecorder
	)
	wg.Go(func() {
		sent = s.asBrowser(t, phone.copyOf(), http.MethodPost, "/api/v1/invites", inviteBody(t, "Kim", "kim@example.com"))
	})
	s.waitForALockWait(t, 1)
	require.Equal(t, http.StatusNoContent, s.asBrowser(t, laptop, http.MethodDelete, "/api/v1/devices/"+phoneDevice.String(), "").Code)
	release()
	wg.Wait()
	requireRefusal(t, sent, http.StatusUnauthorized, "not_signed_in")
	assert.Zero(t, s.rows(t, "invites"))
	noMail(t, s.mailbox)
}

// The password check holds the asking device's row while it counts a try, and
// its transaction's final check then takes the session's row. Signing out
// everywhere else must take that device's row before it deletes any session,
// as every flow does (member, devices, sessions), or the two wait for each
// other. The token is created before the sign-out or refused with 401, never
// a server error and never a wait for the database to break a deadlock.
func TestCreatingATokenNeverDeadlocksWithSigningOutEverywhereElse(t *testing.T) {
	for _, from := range []string{"the same session", "another session of the member"} {
		t.Run(from, func(t *testing.T) {
			s, hooks, laptop, phone, _ := guardSetup(t, func() appStack { return newAppStack(t, proxiedConfig()) })
			// The token is asked by the laptop's session, which holds the laptop's device
			// in the middle of its password check; the sign-out comes from the same
			// session, or from the phone, which makes the laptop's session end.
			asker, asked := laptop.copyOf(), laptop
			if from != "the same session" {
				asked = phone
			}
			held, release := make(chan struct{}), make(chan struct{})
			hooks.afterLockOwn = func() {
				close(held)
				<-release // the device's row is held, the session's is not yet taken
			}
			var (
				wg      sync.WaitGroup
				created *httptest.ResponseRecorder
				ended   *httptest.ResponseRecorder
			)
			wg.Go(func() {
				created = s.asBrowser(t, asker, http.MethodPost, agentTokensPath, withTestPassword(`{"name":"bot","access":"read"}`))
			})
			<-held
			wg.Go(func() { ended = s.signOutOthers(t, asked) })
			s.waitForALockWait(t, 1) // the sign-out waits for the laptop's device
			close(release)
			wg.Wait()

			require.Equal(t, http.StatusNoContent, ended.Code, ended.Body.String())
			assert.Contains(t, []int{http.StatusCreated, http.StatusUnauthorized}, created.Code, created.Body.String())
			assert.Empty(t, s.logs.AtLevel("ERROR"), "no deadlock was broken by the database")
		})
	}
}

// Every flow that locks or deletes a session meets the check, with no deadlock
// and no failure of the server, with the race detector on: requests that
// write, read and create credentials, against signing out, removing a device,
// signing out everywhere else, signing in, removing a member and a new
// password, again and again.
func TestTheSessionCheckNeverDeadlocksWithTheFlowsThatEndSessions(t *testing.T) {
	s := newInviteAppStack(t, proxiedConfig())
	ada := s.newMember(t, "ada@example.com")
	owner := membersAPI{s, ada.session()}
	rounds := 8
	if testing.Short() {
		rounds = 2
	}
	allowed := map[int]bool{
		http.StatusOK: true, http.StatusCreated: true, http.StatusNoContent: true, http.StatusUnauthorized: true,
		http.StatusNotFound: true, http.StatusConflict: true, http.StatusTooManyRequests: true, http.StatusAccepted: true,
		http.StatusUnprocessableEntity: true,
	}
	for round := range rounds {
		s.clock.Advance(2 * time.Minute) // sessions renew: Touch runs in the middle of it all
		email := fmt.Sprintf("kim%d@example.com", round)
		kim, kimMe := s.inviteMember(t, owner, "Kim", email)
		kimDevice, other := newBrowser(), newBrowser()
		kimDevice.cookies[kim.Name] = kim
		require.Equal(t, http.StatusOK, s.signInAs(t, other, fmt.Sprintf("198.51.100.%d", 150+round), email, testPassword).Code)
		phone := newBrowser()
		require.Equal(t, http.StatusOK, s.signInAs(t, phone, fmt.Sprintf("198.51.100.%d", 170+round), "ada@example.com", testPassword).Code)
		phoneDevice := s.deviceIDOf(t, phone)
		adaDevice := s.deviceIDOf(t, ada)

		type call struct {
			name string
			do   func() *httptest.ResponseRecorder
		}
		calls := []call{
			{"ada creates a token", func() *httptest.ResponseRecorder {
				return s.asBrowser(t, ada, http.MethodPost, agentTokensPath, withTestPassword(`{"name":"bot","access":"read"}`))
			}},
			{"ada's phone creates a task", func() *httptest.ResponseRecorder {
				return s.asBrowser(t, phone.copyOf(), http.MethodPost, "/api/v1/tasks", taskBody(t, "Bins", "noDate", "", nil))
			}},
			{"ada's phone reads", func() *httptest.ResponseRecorder {
				return s.asBrowser(t, phone.copyOf(), http.MethodGet, "/api/v1/now", "")
			}},
			{"kim creates a token", func() *httptest.ResponseRecorder {
				return s.asBrowser(t, kimDevice, http.MethodPost, agentTokensPath, withTestPassword(`{"name":"bot","access":"read"}`))
			}},
			{"kim's other device creates a task", func() *httptest.ResponseRecorder {
				return s.asBrowser(t, other.copyOf(), http.MethodPost, "/api/v1/tasks", taskBody(t, "Dust", "noDate", "", nil))
			}},
			{"ada signs out the phone", func() *httptest.ResponseRecorder {
				return s.asBrowser(t, phone, http.MethodDelete, "/api/v1/session", "")
			}},
			{"ada removes the phone's device", func() *httptest.ResponseRecorder {
				return s.asBrowser(t, ada, http.MethodDelete, "/api/v1/devices/"+phoneDevice.String(), "")
			}},
			{"the phone removes ada's other device, crossing the removal above", func() *httptest.ResponseRecorder {
				return s.asBrowser(t, phone.copyOf(), http.MethodDelete, "/api/v1/devices/"+adaDevice.String(), "")
			}},
			{"ada's phone creates a token, against the sign-out of another session", func() *httptest.ResponseRecorder {
				return s.asBrowser(t, phone.copyOf(), http.MethodPost, agentTokensPath, withTestPassword(`{"name":"bot","access":"read"}`))
			}},
			{"ada signs out everywhere else", func() *httptest.ResponseRecorder { return s.signOutOthers(t, ada.copyOf()) }},
			{"ada signs in again", func() *httptest.ResponseRecorder {
				return s.signInAs(t, newBrowser(), fmt.Sprintf("198.51.100.%d", 190+round), "ada@example.com", testPassword)
			}},
			{"ada removes kim", func() *httptest.ResponseRecorder {
				return s.asBrowser(t, ada, http.MethodDelete, "/api/v1/members/"+kimMe.Member.Id.String(), "")
			}},
		}
		var (
			wg    sync.WaitGroup
			start = make(chan struct{})
			codes = make([]int, len(calls))
		)
		for i, c := range calls {
			wg.Go(func() {
				<-start
				rec := c.do()
				codes[i] = rec.Code
				assert.NotContains(t, rec.Body.String(), "deadlock", c.name)
			})
		}
		wg.Add(1)
		go func() { // the sweeps, meanwhile
			defer wg.Done()
			<-start
			_, _ = s.sweeper.Accounts.Sweep(t.Context())
		}()
		close(start)
		wg.Wait()
		for i, c := range calls {
			assert.True(t, allowed[codes[i]], "round %d: %s answered %d", round, c.name, codes[i])
			assert.Less(t, codes[i], 500, "round %d: %s", round, c.name)
		}
		// Whatever the order, ada's own browser is still signed in unless it was ended.
		s.requireSessionsBounded(t, fmt.Sprintf("round %d", round))
		for _, rec := range s.logs.AtLevel("ERROR") {
			t.Errorf("round %d: server error logged: %s", round, rec.Message)
		}
		ada = laterOf(t, ada, s, "ada@example.com", fmt.Sprintf("198.51.100.%d", 210+round))
		owner = membersAPI{s, ada.session()}
		// Kim leaves (again, when the stress already removed them), so that
		// the household has room for the next round.
		s.asBrowser(t, ada, http.MethodDelete, "/api/v1/members/"+kimMe.Member.Id.String(), "")
	}
}

// laterOf returns ada's browser when it is still signed in, and one signed in
// again otherwise: the stress may have ended it, which is one of its answers.
func laterOf(t *testing.T, b *browser, s appStack, email, addr string) *browser {
	if s.asBrowser(t, b, http.MethodGet, "/api/v1/me", "").Code == http.StatusOK {
		return b
	}
	fresh := newBrowser()
	s.signInAs(t, fresh, addr, email, testPassword)
	return fresh
}
