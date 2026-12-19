# Contact order: block, unblock, trust, pause, the classes

Applies to the acts with `ordered: true` in `acts.ts` (`block`, `unblock`, `giveTrust`,
`withdrawTrust`, `setPaused`, `setClass`) and to their part of the command service in `session.ts`.
Architecture §3.4, issue #425, paper "Nachricht als Trust Task" §7, review 483 rounds 1 to 3.

## Lanes

Each ordered act names its **lanes** (`acts.ts` `lanes(input)`): the parts of the contact's state
it sets, the class settings of Trust 2810 and the block, every effect the act has. `giveTrust` and
`withdrawTrust` set `anchorMapping`; `setPaused` sets `star` and `groupStar`; `block` and `unblock`
set `block`, `star` and `groupStar` (the pause is part of the block); `setClass` sets its class.

## Invariant

A taken gesture stays binding for every part of the state it sets until it ran, or until a newer
gesture replaced all of those parts. Per part, the last gesture taken sets the target state. A
partial state (block without pause, pause without the groupStar) never exists without a running or
a planned completion.

"Taken" means journaled: the handle's `journaled` resolved `true`. A gesture refused before its
journal (locked, a failed journal write) was not taken and changes nothing.

## Queue

Per contact the open ordered records form one queue, in the order the gestures were taken. The
order is the record's `seq`: greater than every open record of the contact when it was journaled
(a timestamp would not tell two gestures of one millisecond apart). Live handling and every
recovery use the same order. Records written before 3.0.4 have no `seq` and come first.

A newer gesture **supersedes** an older open record only when its lanes cover the older one's
whole: then every part the older one would set is set by the newer one anyway, and the older
one's pending obligation is replaced (a `setClass anchorMapping` covers a `giveTrust`, a
`setPaused` a `setClass star`, an `unblock` a `block`). Only the obligation is replaced: what the
older one's library act already committed stands and is overwritten by the newer one's act. A
record the newer gesture covers only in part, or not at all, stays ahead of it in the queue.

## Section

Per contact one serial section (`section(target, …)`). It is entered **synchronously** when the
gesture is taken, so the order of the sections is the order of the gestures. One section holds the
whole handling, nothing of it runs outside:

1. **Dedupe**: read the contact's open ordered records, in queue order.
2. **Journal**: one write. The same gesture with the same input at the end of the queue is reused
   (its actId, no new record); otherwise a new record (`journaled`, next `seq`) plus the end of every
   older record it covers, as `done` with `refused/superseded`. After this write the gesture is
   taken.
3. **Queue ahead**: every open record ahead of it gets its attempt (step 4), oldest first. One that
   stays open holds the rest: the gesture is taken, open, waits behind it; its handle's `done`
   answers `infra/unknown-outcome` (retryable), and the planned recovery of the record ahead carries
   the whole queue.
4. **Attempt**: the library act under the record's actId (`block` and `unblock`: two acts under part
   ids `<actId>:block` + `<actId>:pause`, or `<actId>:unblock` + `<actId>:resume`; each part first
   asks the library's act journal, `holder.replay`, and only a missing one runs). A first run and
   every recovery are the same call, so an act never runs twice under its actId.
5. **Finish**: the record `done` with its outcome, in one write.

Recovery (backoff timer, activation, network return, a new opening, `retryIntent`) is per contact
and enters the same section. There it reads the contact's queue and gives every record steps 4
and 5, oldest first; one that stays open holds the rest, with the next recovery planned.
`retryIntent(actId)` answers for that record (#484): its attempt's result, `infra/unknown-outcome`
while it waits behind a record that stayed open, `refused/superseded` once it is no longer open.

## Invalid journal

Open ordered records of one contact whose order cannot be told (the same `seq`, or two without
one) were not written under the contract; the app never shipped a journal written without it (no
migration code). At opening, before any recovery, every such set has all of them dropped from the
journal; nothing of them runs, the library state stays as it is, and the diagnostic store gets one
entry with the code `contact-order-invalid-journal` and no content (no contact, no input). The
entry reaches the store only once the opening is the one in use; an opening a lock overtook
records nothing. A failed drop aborts the opening; the next opening drops. Recovery meeting such
records during a session drops them the same way. Several open records of one contact are no
longer invalid by themselves: they are the queue.

## Joining

While a gesture runs, the same gesture again (same dedupe key, same input) joins its handle, but
only if it is still the last gesture taken on the contact (`lastTaken`). Anything else enters a new
section behind the running one.

## Failures

| Where | Record | Next |
|---|---|---|
| journal write fails | unchanged (older records stay as they were) | gesture not taken; an older open record keeps its planned recovery |
| the act throws (storage) | `outcome-unknown`, attempts + 1 | recovery planned: 2 s, 10 s, 60 s, then every 60 s (failed attempts per contact in this opening; a finished record resets them and cancels the planned recovery); the queue behind it waits |
| the act is refused with a transient code (`errors.ts` `TRANSIENT_REFUSALS`: the library could not write its log, a device log behind) | `outcome-unknown`, attempts + 1 | recovery planned as above; the queue behind it waits; the handle answers `infra/unknown-outcome` like every open path (#485) |
| a later part is refused after an earlier one committed (`acts.ts` `PartialRefusal`: a block without its pause) | `outcome-unknown`, attempts + 1 | recovery planned as above; the queue behind it waits; the handle answers `infra/unknown-outcome` (the invariant: no partial state without a planned completion; the pinned library refuses no pause or resume) |
| the act is refused for good (every other case, `unknown-contact` among them) | `done` with the refusal | none: a refusal is the library's answer to this state, a repeat would get the same; the queue moves on, the human sees the refusal |
| finish write fails | stays open | recovery planned; the act answers from the library's journal, no second act |
| gate closed (lock) | unchanged | the next opening completes the queue after its resume (`replayOpen`) |

## A block ends the wait

A `block` gesture, once taken, has one effect of its own on this device: every message the app holds
unsent because the relationship was not ready (`held: 'not-ready'`, no digest) for the person as the app
knows it then (the ids of the gesture's section, its aliases included) is held as blocked, in the
journal's own write (step 2). Such a message is never sent on its own, also not after an `unblock`; the
human sends the text again as a new message. This holds also when the library refuses the block later, and
when an `unblock` replaces the block's record before it ran: the `unblock` replaces the obligation toward
the library, not the decision about the messages. A journal write that fails changes nothing.

The block's journal (read and write) runs in the session's serial queue, where every other writer of a
message line writes: the take-over (which applies the same rule to what it takes over, `ingest.ts`
`heldByBlock`), an act's result, a held send's start. A send that may find its draft held (a held draft the
app releases, a record taken before and run again; not a fresh gesture of the composer, whose draft is new)
reads its line and puts its act into the library's queue in one task of that queue: a line held as blocked
starts nothing, and the act ends refused; otherwise the act stands in the library's queue ahead of every
block whose journal comes later, and its line shows what went out. A refusal written later and an expiry
keep a line held as blocked as it is.

## A contact joined meanwhile

After a second meeting the library keeps a fresh contact for a while and then joins it into the
contact known before (the chaining, Trust 6a.4; a merge, 2140): the known contact stays the entry,
the fresh id becomes one of its aliases. The library joins restrictively: the entry is blocked
where one of the two was (Message Tasks RLTP-MSG-6030), a class is `off` where one held `off`
(Trust 2160).

**Taken once the app has read the join.** From the sync that shows the join in the session's contact
view (`entries`), `session.intent` reads every contact id of a command as its entry (`entries.ts`)
before the section, the dedupe key, the actId and the journal see it. A command under an alias is the
entry's command, in the entry's one queue; everything above holds unchanged. A command taken under the
fresh id after the holder joined it and before that sync is one of the records below.

`giveTrust` reads the block of its contact inside the act (`acts.ts`), behind every gesture taken
before it: trust toward a blocked contact is refused (`contact-blocked`) when it runs, not when the
screen offered it.

**Keys.** A command knows where its dedupe key holds a contact (`acts.ts` `keyContact`; `send`,
`decide` and the codes name none). Only that part is read as its entry, at the acceptance, when a
running gesture or an open record is looked for (`keyNow`, `runningUnder`: found under any id of the
person), and when a journaled key is read. A draft key or a group id that equals a contact id stays
what it is.

**Open across the join.** A record of the contact order can be taken for the fresh contact, or for the
known one, before the app read their join and run only after it: held, after a failure, after a restart.
Four rules cover it.

1. *The gesture names what it saw.* A record carries the `joined` mark (the library's
   `ContactView.joined`) of the contact the human tapped, as the read models published last showed it,
   and its act hands it back (`ifJoined`). Not as the session holds the holder's views: those are taken
   over before they are published, and a gesture in between still saw two contacts. A gesture on a
   contact the read models do not hold, and a record journaled before the mark existed (an earlier
   build), run with no contact's mark: where they lift they are refused, what an act of theirs already
   committed stands, and the human takes the gesture again. The library judges where the act commits: an act that lifts (`unblock`, the pause ended,
   `giveTrust`, a class not `off`) is refused with `contact-joined` once an entry or a relationship was
   joined into the contact since; an act that restricts runs on the person as it is. So no gesture lifts
   a restriction of a person it did not see, a restriction taken for either contact holds for the
   person, and no reading of the app stands between the judgement and the act. The handle answers
   `refused/superseded`: the gesture was overtaken and is taken again where it is still wanted. That
   also holds where the other contact brought no restriction: the library does not keep what each held.
2. *The queue is the person's; a gesture reaches what it saw.* A join may widen what a gesture waits
   for, never what it reaches. A gesture waits behind whatever runs under any id the session knows of
   the person, and takes its place behind every open record under them. It replaces, reuses and runs
   ahead of itself only the records whose own gesture was for a contact the screen showed as this one
   (the id tapped, kept in the record's input; the id a record is kept under may be the joined
   person's already while the screen showed two): an `unblock`
   of the fresh contact, tapped while the screen still showed two, does not end an open `block` of the
   known one; it is refused, and that `block` runs by its own recovery. The same the other way round: a `block` of
   the fresh contact tapped in that state is not ended by an `unblock` of the known one. Once the screen
   shows one contact, a gesture on it replaces what it covers under both earlier ids. A recovery's queue is the open
   records under every id the person has now. A gesture taken on the person
   after the join comes behind the records left over under either id (its `seq` is greater than all of
   them), replaces those it covers and waits for the rest: the last gesture taken sets the state.
   Records left over under two ids were both taken before the join and may share a `seq`. Their order
   changes nothing: of those, every lifting act is refused and the restricting ones set the same state
   in either order; it is fixed by `seq`, time and actId. A gesture does not replace a record under an
   id it did not see. The section is the person's too: it runs behind whatever runs under any of its
   ids. Whoever enters a section reads and runs the records under the ids it entered for and no others:
   a record under an id that joined the person since may be running in a section of its own. A recovery
   waits for the contacts of its opening, without which the ids of a person are not known.
3. *The same gesture after the join is another.* A gesture joins a running one, or reuses an open
   record, only with the same mark.
4. *A block stays whole.* An `unblock` refused as joined may have replaced a half-done `block` when it
   was journaled. Where the person is blocked it sets the pause (`<actId>:whole`); a failure there
   keeps the record open. A later part refused as joined after a committed one (the resume of an
   `unblock`) ends the record: the pause it would lift may be the other contact's.

## Timers

A planned recovery is a timer of the opening (`LIFECYCLE.md`, register): the end of the opening
(lock, switch, delete) and a failed opening cancel it with every other timer and drop the
reference, so a closed opening's holder is not kept until the timer is due. A timer of an ended
opening that fires anyway does nothing. The open record stays in the journal; the next opening
completes it after its resume (`replayOpen`), with the backoff starting again at 2 s.

## Deadline

Ordered records never expire. Past the manual limit (89 days) and past the library's retention
(90 days) recovery still completes them: these acts set a state on this device and send nothing, so
a part the library forgot runs again and sets the same state (Anton 21.10.: complete silently, no
question to the human). `expireOpen` skips them; `discardIntent` refuses them (a dropped record
would leave a partial state).

## Tests

`tests/rltp/contact-order-queue.test.ts` holds the matrix of the queue: the lanes of two gestures
independent, covering whole, or overlapping in part; the older one failing in the library's store
(lasting into the retry the newer one triggers); completed live and after a reopening; plus a
failure after a committed part (the block's pause), a finish lost between the library's commit and
the journal, and a final refusal that does not hold the queue.
`tests/crash/contact-order-interleavings.test.ts` holds every step above (dedupe, journal, each
part, finish; before and after), fails the journal and the pause or resume part, reopens the
session and lets the deadline pass while locked, also while a recovery is planned on the clock
(after every lock no timer of the ended opening is left); it checks the invariant only from the library's
contact view, the intent journal and the library's act journal. `tests/rltp/review-422-r4.test.ts`
holds the two counter cases of #425, `tests/rltp/review-422-r5.test.ts` a transient refusal, finish
failures and a dedupe read held across a reopening, `review-422-r5`/`-r6` the invalid journal
(records without `seq`), `review-422-r8` (#428) the timers at lock, after a failed opening and a
timer of an ended opening that fires anyway, plus a `gc-only` probe that the locked opening's holder
is collectible before its planned recovery was due. `tests/rltp/trust.loopback.test.ts` holds the
trust acts in the queue (review 483 B1, rounds 1 to 3). `tests/rltp/re-meet-commands.loopback.test.ts` and
`re-meet-order.loopback.test.ts` hold the commands on a person met again, once its ids are one;
`re-meet-across-join.loopback.test.ts` those open across the join: the runs of #566, a part committed
before the join, and generated runs with the join anywhere between the commands.
