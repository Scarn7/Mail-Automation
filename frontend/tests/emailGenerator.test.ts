import assert from "node:assert/strict";
import test from "node:test";
import {
  findInvalidPlaceholders,
  generateAllEmailDrafts,
  generateAllExternalEmailDrafts,
  generateEmailDraft,
  resetEmailDraft,
  setDraftReviewStatus,
  updateEmailDraft,
} from "../src/services/emailGenerator.ts";
import type { FacultyMember } from "../src/types/allocation.ts";

const sampleFaculty: FacultyMember[] = [
  {
    email: "  ALICE@Example.com ",
    name: "Dr. Alice Rao",
    vce_id: "VCE101",
    total_scripts: 55,
    pending_scripts: 20,
    allocations: [
      {
        row_number: 2,
        exam_type: "End Sem",
        theory_supply: "Theory",
        sem: "IV",
        subject_code: "CS401",
        subject_name: "Algorithms",
        total: 35,
        pending: 15,
        alloc_date: "2026-12-20",
        last_date: "2026-12-28",
      },
      {
        row_number: 3,
        exam_type: "Mid Sem",
        theory_supply: "Supply",
        sem: "VI",
        subject_code: "CS602",
        subject_name: "Compilers",
        total: 20,
        pending: 5,
        alloc_date: "2026-12-19",
        last_date: "2026-12-26",
      },
    ],
  },
  {
    email: "bob@example.com",
    name: "Prof. Bob Nair",
    vce_id: "VCE102",
    total_scripts: 30,
    pending_scripts: 10,
    allocations: [
      {
        row_number: 4,
        exam_type: "End Sem",
        theory_supply: "Theory",
        sem: "II",
        subject_code: "EC201",
        subject_name: "Signals",
        total: 30,
        pending: 10,
        alloc_date: "2026-12-21",
        last_date: "2026-12-30",
      },
    ],
  },
];

test("generateEmailDraft includes only that faculty member's details", () => {
  const draft = generateEmailDraft(sampleFaculty[0]);

  assert.equal(draft.email, "alice@example.com");
  assert.equal(draft.facultyName, "Dr. Alice Rao");
  assert.equal(draft.vceId, "VCE101");
  assert.equal(draft.isEdited, false);
  assert.equal(draft.reviewStatus, "unreviewed");
  assert.ok(draft.subject.includes("VCE101"));
  assert.ok(draft.body.includes("CONTROLLER OF EXAMINATIONS"));
  assert.ok(draft.body.includes("Dr. Alice Rao, VCE101"));
  assert.ok(draft.body.includes("alice@example.com"));
  assert.ok(draft.body.includes("Dear Dr. Alice Rao & VCE101,"));
  assert.ok(draft.body.includes("Exam Type : End Sem . Theory"));
  assert.ok(draft.body.includes("Semester : IV"));
  assert.ok(draft.body.includes("Subject Code : CS401"));
  assert.ok(draft.body.includes("Subject Name : Algorithms"));
  assert.ok(draft.body.includes("Total Scripts Allocated : 35"));
  assert.ok(draft.body.includes("Allocated / Pending Scripts : 15"));
  assert.ok(draft.body.includes("Allocation Date : 20.12.2026"));
  assert.ok(draft.body.includes("Last Date : 28.12.2026"));
  assert.ok(draft.body.includes("Exam Type : Mid Sem . Supply"));
  assert.ok(draft.body.includes("NOTE: The Evaluation ERP will be active every day from 9:00 AM to 4:20 PM only."));
  assert.ok(draft.body.includes("*As per the guidelines of JNTUH, we are required to complete all E1, E2, and E3 evaluations, process the result and submit the results within 28 days *"));
  assert.ok(draft.body.includes("Vardhaman College of Engineering"));
  assert.ok(draft.body.includes("Hyderabad."));
  assert.ok(!draft.body.includes("Bob Nair"));
  assert.ok(!draft.body.includes("EC201"));
});

test("generateAllEmailDrafts isolates edits, review status, and resets", () => {
  const drafts = generateAllEmailDrafts(sampleFaculty);
  assert.deepEqual(Object.keys(drafts), [
    "alice@example.com",
    "bob@example.com",
  ]);

  const bobBefore = { ...drafts["bob@example.com"] };
  const reviewedAlice = setDraftReviewStatus(
    drafts["alice@example.com"],
    "reviewed"
  );
  assert.equal(reviewedAlice.reviewStatus, "reviewed");

  const editedAlice = updateEmailDraft(reviewedAlice, {
    subject: "Custom Subject Line",
  });
  assert.equal(editedAlice.isEdited, true);
  assert.equal(editedAlice.reviewStatus, "unreviewed");

  const updatedMap = {
    ...drafts,
    "alice@example.com": editedAlice,
  };
  assert.deepEqual(updatedMap["bob@example.com"], bobBefore);

  const revertedAlice = updateEmailDraft(editedAlice, {
    subject: editedAlice.originalSubject,
  });
  assert.equal(revertedAlice.isEdited, false);

  const resetAlice = resetEmailDraft(editedAlice);
  assert.equal(resetAlice.subject, resetAlice.originalSubject);
  assert.equal(resetAlice.body, resetAlice.originalBody);
  assert.equal(resetAlice.isEdited, false);
  assert.equal(resetAlice.reviewStatus, "unreviewed");

  // Original faculty object remains untouched
  assert.equal(sampleFaculty[0].name, "Dr. Alice Rao");
  assert.equal(sampleFaculty[0].allocations.length, 2);
});

test("custom template supports spaced columns, empty cells, and flags invalid placeholders", () => {
  const columns = [
    "Faculty Name",
    "VCE ID",
    "Faculty Mail",
    "Exam Type",
    "Theory/Supply",
    "Sem",
    "Subject Code",
    "Subject Name",
    "Total",
    "Pending",
    "Alloc. Date",
    "Last Date",
    "Department Name",
    "Room Number",
  ];
  const facultyWithOptional: FacultyMember = {
    email: "carol@example.com",
    name: "Dr. Carol",
    vce_id: "VCE200",
    total_scripts: 25,
    pending_scripts: 5,
    allocations: [
      {
        row_number: 2,
        exam_type: "Mid",
        theory_supply: "Theory",
        sem: "II",
        subject_code: "IT201",
        subject_name: "Networks",
        total: 10,
        pending: 2,
        alloc_date: "2026-12-20",
        last_date: "2026-12-25",
        fields: {
          "Department Name": "IT",
          "Room Number": "C-101",
        },
      },
      {
        row_number: 3,
        exam_type: "End",
        theory_supply: "Supply",
        sem: "IV",
        subject_code: "IT402",
        subject_name: "DBMS",
        total: 15,
        pending: 3,
        alloc_date: "2026-12-21",
        last_date: "2026-12-29",
        fields: {
          "Department Name": "IT",
          "Room Number": "",
        },
      },
    ],
  };

  const invalid = findInvalidPlaceholders(
    "Hello {{Faculty Name}} {{Bad Field}}",
    "Dept: {{Department Name}}\nMissing: {{Not A Column}}",
    columns
  );
  assert.deepEqual(invalid, ["Bad Field", "Not A Column"]);

  const draft = generateEmailDraft(
    facultyWithOptional,
    {
      subject: "Eval {{Department Name}} - {{VCE ID}}",
      body: [
        "Dear {{Faculty Name}},",
        "",
        "Subject: {{Subject Name}} | Room: {{Room Number}}",
        "",
        "End.",
      ].join("\n"),
    },
    columns
  );

  assert.equal(draft.subject, "Eval IT - VCE200");
  assert.equal(
    draft.body,
    [
      "Dear Dr. Carol,",
      "",
      "Subject: Networks | Room: C-101",
      "",
      "Subject: DBMS | Room: ",
      "",
      "End.",
    ].join("\n")
  );
});

test("external email generator substitutes merged fields flatly without repeating lines", () => {
  const columns = [
    "Faculty Name",
    "Faculty Email",
    "College Name",
    "Department",
    "Date",
  ];
  const externalFaculty: FacultyMember[] = [
    {
      email: "kumar@collegeb.edu",
      name: "Dr. Kumar",
      vce_id: "",
      total_scripts: 0,
      pending_scripts: 0,
      allocations: [
        {
          row_number: 2,
          exam_type: "",
          theory_supply: "",
          sem: "",
          subject_code: "",
          subject_name: "",
          total: 0,
          pending: 0,
          alloc_date: "",
          last_date: "",
          fields: {
            "Faculty Name": "Dr. Kumar",
            "Faculty Email": "kumar@collegeb.edu",
            "College Name": "College B",
            Department: "ECE",
            Date: "25.12.2026",
          },
        },
        {
          row_number: 3,
          exam_type: "",
          theory_supply: "",
          sem: "",
          subject_code: "",
          subject_name: "",
          total: 0,
          pending: 0,
          alloc_date: "",
          last_date: "",
          fields: {
            "Faculty Name": "Dr. Kumar",
            "Faculty Email": "kumar@collegeb.edu",
            "College Name": "College B",
            Department: "ECE",
            Date: "26.12.2026",
          },
        },
      ],
      fields: {
        "Faculty Name": "Dr. Kumar",
        "Faculty Email": "kumar@collegeb.edu",
        "College Name": "College B",
        Department: "ECE",
        Date: "25.12.2026, 26.12.2026",
      },
    },
  ];

  const drafts = generateAllExternalEmailDrafts(
    externalFaculty,
    {
      subject: "Visit {{College Name}} - {{Date}}",
      body: "Dear {{Faculty Name}},\nDepartment: {{Department}}\nDates: {{Date}}\nMissing: {{Unknown}}",
    },
    columns
  );
  const draft = drafts["kumar@collegeb.edu"];
  assert.ok(draft);
  assert.equal(draft.subject, "Visit College B - 25.12.2026, 26.12.2026");
  assert.equal(
    draft.body,
    "Dear Dr. Kumar,\nDepartment: ECE\nDates: 25.12.2026, 26.12.2026\nMissing: {{Unknown}}"
  );
});
