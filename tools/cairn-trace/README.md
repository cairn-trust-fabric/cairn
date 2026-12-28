# CAIRN Trace

**A record of what your coding agent did, and a check for what the record missed.**

One file, no dependencies, no account, and nothing leaves your machine. It needs Node 20 or later.

```bash
node cairn-trace.mjs demo              # see all of it on made-up events, in a temporary folder
node cairn-trace.mjs install --write   # record Claude Code in this project
```

Start a new Claude Code session, do some work, then:

```bash
node cairn-trace.mjs show      # what the agent did
node cairn-trace.mjs verify    # has the record been changed?
node cairn-trace.mjs check     # did the record miss anything?
node cairn-trace.mjs report --out trace.html
```

## Two questions, not one

**"Has this record been changed?"** Every record carries the hash of the one before it, so an edit, a removal or
a reordering shows. Other open-source tools do this too, and do it well.

**"Is anything missing from it?"** A hash chain cannot answer that. If the recorder was off for an hour, the chain
is perfect and the hour is gone. If somebody removes a record and rebuilds every hash after it, the chain is
perfect again.

`check` compares the record with the transcript the agent keeps for itself, subagents included, and names every
tool call that is in one and not the other. This is from a real Claude Code session, after we removed one file
write from the record and rebuilt the chain:

```
$ cairn-trace verify
UNCHANGED. 25 records, every hash recomputed and every link followed.

$ cairn-trace check
  THE TWO DISAGREE.
  1 call the agent made that the record does not have:
    - Write: …/out.txt  [toolu_write]
```

## Check it without us

[`verify.py`](verify.py) is a separate implementation of the hash check in about 30 lines of Python, using nothing
of ours. The rule is `SHA-256(previous hash + the record without its hash, as JSON with sorted keys and no
spaces)`. Write your own if you prefer.

```bash
python3 verify.py ~/.cairn-trace/trace.jsonl
```

To catch a rebuilt chain without the transcript, note the head hash somewhere this user cannot change (a ticket,
an email, a commit on another machine), then ask for it later:

```bash
node cairn-trace.mjs head
node cairn-trace.mjs verify --expect <the hash you noted>
```

## What is stored

For each tool call: when it was asked for, when it finished or failed, the tool, a one-line summary with recognised
credentials removed, a SHA-256 of the full input and of the output, and which subagent made it. For each prompt: its
digest and length, not its words.

The digests let somebody holding the original show that it is the one recorded. A digest of something short or
guessable can be found by guessing, so treat the record as private. `--full` stores tool inputs, and `--prompts`
stores what was asked. The record is one file, `~/.cairn-trace/trace.jsonl`, unless you set `--dir` or
`CAIRN_TRACE_DIR`.

## When recording fails

By default the agent carries on, and the failure is shown. With `install --strict --write`, **a call that cannot be
recorded does not run**. That covers a full disk or an unwritable folder. It does not cover Node being missing or the
hook being removed: `check` finds those afterwards.

## What it does not do

- **It is tamper-evident, not tamper-proof.** The file belongs to the user the agent runs as.
- **It records what the host reports.** If a command starts another program, that program's own actions are not here.
- **Agreement is not proof.** The transcript is an ordinary file too. Somebody who changes both, consistently, is
  caught only by a head hash you noted elsewhere.
- **A transcript can be gone.** Claude Code deletes old ones. `check` then says "not checked", never "nothing missed".
- **It is not a gate.** It does not judge or block an action. The full
  [CAIRN application](https://github.com/cairn-trust-fabric/cairn) does that, for the tools that go through it.
- **It does not make you compliant with anything.** It gives you a record. What that record satisfies is for you and
  your auditor.

## Which agents

| Agent       | How it was checked                                                                                           |
| ----------- | ------------------------------------------------------------------------------------------------------------ |
| Claude Code | Run for real, versions 2.1.76 and 2.1.358 on Windows, against a scripted model: parallel calls, a failure, a refusal and a subagent |
| Codex       | `--host codex`. Written from its documentation and not yet run inside it. `check` is not supported            |
| Cursor      | `--host cursor`. The same, and calls are recorded only when they finish                                       |

Each hook starts Node, which took about 70 ms on the desktop we measured, twice per tool call.

`install` shows you the change and writes nothing until you add `--write`. It then keeps a copy of the settings file
as it was, and leaves other hooks alone. `uninstall --write` removes its own entries and nothing else.

Apache 2.0.
