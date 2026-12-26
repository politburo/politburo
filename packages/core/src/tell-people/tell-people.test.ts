import { describeTellPeopleContract } from "../../test-support/tell-people-contract.ts";
import { silentTellPeople } from "./tell-people.ts";

describeTellPeopleContract("the plain default, silentTellPeople", () => silentTellPeople);
