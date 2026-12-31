# When can a role invite open a group position? (#585)

Owners and admins can issue a [group invite](../design/groups.md#joining) now. Every fresh group join stays closed until [#586](https://github.com/politburo/politburo/issues/586) lets the session leave. A retry of a committed join must still work after rollback. It reads the redemption, creation and binding together and checks that they name the same position and invite. A numbered join still has just the redemption and binding.

The invite identifies the group by key, role and the first version of the current uninterrupted run of that pair. A change of ceiling preserves an invite. Removing the group or changing its role invalidates it even if a later apply restores the original file.

Every position creation and role invite now uses version 2. The first page of a person's position list reads the latest apply for the complete group list. That includes empty groups and avoids folding the full topology history.

## Rollback

The owners chose to ship schema step 30 in 7a on its own. **Deployment moves the rollback floor for every workspace, including one without groups.** Once 7a opens a workspace, a server at schema step 29 or earlier refuses to reopen it. Any fix for 7a must go forward. This makes 7a a rollback target for 7b after the first join.

The join records the name and open position in the transaction that binds the session. Rebuilding from the log keeps every name, including retired names. Only open positions stay in `group_positions`. An apply reserves the actual key and a full-length id for each open position it carries, including any above a reduced ceiling.

Decided by the owners, 30 Dec 2026.
