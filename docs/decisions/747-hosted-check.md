# When does the hosted check count as the full run? (#747)

One builder’s queue held merged and finished work for hours while it repeated the same steps as CI. Count a passing hosted check on the final head as the full run and report the affected test files, types and lint run locally. Run the full suite locally if the hosted check cannot run or did not run on that head, or if the change affects the checks themselves or how tests are split between jobs.

Decided by the lead, 2 Jan 2027.
