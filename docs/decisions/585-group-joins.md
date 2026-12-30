# When can a role invite open a group position? (#585)

Owners and admins can issue a [group invite](../design/groups.md#joining) now. Every fresh group join stays closed until [#586](https://github.com/politburo/politburo/issues/586) lets the session leave. A retry of a committed join must still work after rollback. It reads the redemption, creation and binding together and checks that they name the same position and invite. A numbered join still has just the redemption and binding.

The invite identifies the group by key, role and the first version of the current uninterrupted run of that pair. A change of ceiling preserves an invite. Removing the group or changing its role invalidates it even if a later apply restores the original file.

Every position creation and role invite now uses version 2. The first page of a person's position list reads the latest apply for the complete group list. That includes empty groups and avoids folding the full topology history.
