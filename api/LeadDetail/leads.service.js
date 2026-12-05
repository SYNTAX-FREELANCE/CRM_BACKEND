const pool = require("../../dbconfig/dbconfig");
const {
  getCustomer,
  getVehicles,
  getLeads,
  getFollowups,
  getStatusHistory,
} = require("./helper");

const query = (sql, values = []) => {
  return new Promise((resolve, reject) => {
    pool.query(sql, values, (err, result) => {
      if (err) return reject(err);
      resolve(result);
    });
  });
};

module.exports = {
  getFreshCalls: (empid, callback) => {
    pool.getConnection((err, connection) => {
      if (err) return callback(err);

      connection.beginTransaction((err) => {
        if (err) {
          connection.release();
          return callback(err);
        }

        // STEP 0: Ensure system_controls row exists
        connection.query(
          `INSERT INTO system_controls (empid)
           VALUES (?)
           ON DUPLICATE KEY UPDATE empid = empid`,
          [empid],
          (err) => {
            if (err) {
              return connection.rollback(() => {
                connection.release();
                callback(err);
              });
            }

            // STEP 1: GET CONTROL FLAGS
            connection.query(
              `SELECT allow_next_batch, force_unlock
               FROM system_controls
               WHERE empid = ?`,
              [empid],
              (err, ctrl) => {
                if (err) {
                  return connection.rollback(() => {
                    connection.release();
                    callback(err);
                  });
                }

                const control = ctrl?.[0] || {};
                const allow = control.allow_next_batch || 0;
                const force = control.force_unlock || 0;

                connection.query(
                  `SELECT COUNT(*) AS activeCount
                    FROM employee_active_batches
                    WHERE empid = ?
                      AND is_active = 1
                      AND status = 'ACTIVE'
                      AND batch_source = 'FRESH_CALL'`,
                  [empid],
                  (err, activeRes) => {
                    if (err) {
                      return connection.rollback(() => {
                        connection.release();
                        callback(err);
                      });
                    }

                    const activeCount = activeRes?.[0]?.activeCount || 0;

                    // BLOCK IF ACTIVE LEADS EXIST
                    if (activeCount > 0 && allow !== 1 && force !== 1) {
                      return connection.rollback(() => {
                        connection.release();
                        callback(null, {
                          success: 0,
                          message: "Complete current leads first",
                          data: [],
                        });
                      });
                    }

                    // STEP 3: FETCH NEXT 10 LEADS
                    const fetchQuery = `
                        SELECT
                      l.lead_id,
                      l.status_id,
                      ls.status_name,
                      l.work_status,

                      c.customer_id,
                      c.customer_name,
                      c.mobile_number_1,
                      c.mobile_number_2,
                      c.email,
                      c.address,
                      c.city,
                      c.district,
                      c.state,

                      v.vehicle_id,
                      v.registration_number,
                      v.model,
                      v.vehicle_maker,
                      v.engine_number,
                      v.chassis_number,
                      v.known_policy_expiry_date,

                      p.policy_id,
                      p.policy_number,
                      p.policy_type,
                      p.start_date,
                      p.expiry_date,
                      p.premium_amount

                  FROM leads l
                  INNER JOIN customers c
                      ON c.customer_id = l.customer_id
                  INNER JOIN vehicles v
                      ON v.vehicle_id = l.vehicle_id
                  LEFT JOIN policies p
                      ON p.policy_id = l.policy_id
                  INNER JOIN lead_status_master ls
                      ON ls.status_id = l.status_id

                  WHERE l.assigned_to = ?
                    AND l.status_id = 1
                    AND l.work_status = 'PENDING'
                    AND l.is_locked = 0

                    AND NOT EXISTS (
                        SELECT 1
                        FROM employee_active_batches eab
                        WHERE eab.lead_id = l.lead_id
                          AND eab.empid = l.assigned_to
                          AND eab.is_active = 1
                          AND eab.status = 'ACTIVE'
                          AND eab.batch_source = 'FRESH_CALL'
                    )

                  ORDER BY
                      CASE
                          WHEN v.known_policy_expiry_date IS NULL THEN 1
                          ELSE 0
                      END,
                      v.known_policy_expiry_date ASC,
                      l.created_at ASC

                  LIMIT 50;
                      `;

                    connection.query(fetchQuery, [empid], (err, leads) => {
                      if (err) {
                        return connection.rollback(() => {
                          connection.release();
                          callback(err);
                        });
                      }

                      if (!leads || leads.length === 0) {
                        return connection.commit(() => {
                          connection.release();
                          callback(null, {
                            success: 1,
                            message: "No leads available",
                            data: [],
                          });
                        });
                      }

                      const leadIds = leads.map((l) => l.lead_id);

                      // STEP 4: LOCK LEADS
                      connection.query(
                        `UPDATE leads
                          SET is_locked = 1,
                              work_status = 'IN_PROGRESS',
                              assigned_date = NOW()
                          WHERE lead_id IN (?)`,
                        [leadIds],
                        (err) => {
                          if (err) {
                            return connection.rollback(() => {
                              connection.release();
                              callback(err);
                            });
                          }

                          // STEP 5: GET NEXT BATCH NUMBER
                          connection.query(
                            `SELECT COALESCE(MAX(batch_no),0)+1 AS batchNo
                              FROM employee_active_batches
                              WHERE empid = ?`,
                            [empid],
                            (err, batchResult) => {
                              if (err) {
                                return connection.rollback(() => {
                                  connection.release();
                                  callback(err);
                                });
                              }

                              const batchNo = batchResult[0].batchNo;

                              // Check if any fetched leads already belong to an ACTIVE REALLOCATION batch
                              connection.query(
                                `SELECT lead_id
                                FROM employee_active_batches
                                WHERE empid = ?
                                  AND lead_id IN (?)
                                  AND is_active = 1
                                  AND status = 'ACTIVE'
                                  AND batch_source = 'REALLOCATION'`,
                                [empid, leadIds],
                                (err, existingRows) => {
                                  if (err) {
                                    return connection.rollback(() => {
                                      connection.release();
                                      callback(err);
                                    });
                                  }

                                  const existingLeadIds = new Set(
                                    existingRows?.map((row) => row?.lead_id),
                                  );

                                  // Only insert leads that are NOT already in an ACTIVE REALLOCATION batch
                                  const values = leadIds
                                    .filter(
                                      (leadId) => !existingLeadIds.has(leadId),
                                    )
                                    ?.map((leadId) => [
                                      empid,
                                      leadId,
                                      batchNo,
                                      "ACTIVE",
                                      "FRESH_CALL",
                                    ]);

                                  // Nothing to insert
                                  if (values.length === 0) {
                                    connection.query(
                                      `UPDATE system_controls
                                      SET allow_next_batch = 0,
                                          force_unlock = 0
                                      WHERE empid = ?`,
                                      [empid],
                                      (err) => {
                                        if (err) {
                                          return connection.rollback(() => {
                                            connection.release();
                                            callback(err);
                                          });
                                        }

                                        connection.commit((err) => {
                                          connection.release();

                                          if (err) return callback(err);

                                          callback(null, {
                                            success: 1,
                                            message:
                                              "Existing reallocated batch returned.",
                                            data: leads,
                                          });
                                        });
                                      },
                                    );

                                    return;
                                  }

                                  // STEP 6: SAVE ACTIVE BATCH
                                  connection.query(
                                    `INSERT INTO employee_active_batches
                                        (empid, lead_id, batch_no, status, batch_source)
                                      VALUES ?`,
                                    [values],
                                    (err) => {
                                      if (err) {
                                        return connection.rollback(() => {
                                          connection.release();
                                          callback(err);
                                        });
                                      }

                                      // STEP 7: RESET CONTROL FLAGS
                                      connection.query(
                                        `UPDATE system_controls
                                        SET allow_next_batch = 0,
                                            force_unlock = 0
                                        WHERE empid = ?`,
                                        [empid],
                                        (err) => {
                                          if (err) {
                                            return connection.rollback(() => {
                                              connection.release();
                                              callback(err);
                                            });
                                          }

                                          connection.commit((err) => {
                                            connection.release();

                                            if (err) return callback(err);

                                            callback(null, {
                                              success: 1,
                                              message:
                                                "Next 50 leads assigned successfully",
                                              data: leads,
                                            });
                                          });
                                        },
                                      );
                                    },
                                  );
                                },
                              );
                            },
                          );
                        },
                      );
                    });
                  },
                );
              },
            );
          },
        );
      });
    });
  },
  updateLeadDetail: (data, callback) => {
    pool.query(
      `UPDATE leads
     SET
        status_id = ?,
        remarks = ?,
        work_status= 'COMPLETED',
        edited_by = ?,
        status_changed_at = NOW()
     WHERE lead_id = ?`,
      [data.new_status_id, data.remarks, data.created_by, data.lead_id],
      (err, result) => {
        if (err) return callback(err, null);
        callback(null, result);
      },
    );
  },

  updateExpiryDetailsService: (
    vehicle_id,
    edited_by,
    known_policy_expiry_date,
    callback,
  ) => {
    pool.query(
      `UPDATE vehicles
     SET
        known_policy_expiry_date = ?,
        edited_by = ?
     WHERE vehicle_id = ?`,
      [known_policy_expiry_date, edited_by, vehicle_id],
      (err, result) => {
        if (err) return callback(err, null);
        callback(null, result);
      },
    );
  },
  // UpdateFetchStatusService: (lead_id, edited_by, callback) => {
  //   pool.getConnection((err, connection) => {
  //     if (err) return callback(err, null);

  //     connection.beginTransaction((err) => {
  //       if (err) {
  //         connection.release();
  //         return callback(err, null);
  //       }

  //       connection.query(
  //         `UPDATE leads
  //        SET work_status = 'NOT_STARTED',
  //            edited_by = ?
  //        WHERE lead_id = ?`,
  //         [edited_by, lead_id],
  //         (err) => {
  //           if (err) {
  //             return connection.rollback(() => {
  //               connection.release();
  //               callback(err, null);
  //             });
  //           }

  //           connection.query(
  //             `UPDATE employee_active_batches
  //            SET status = 'COMPLETED'
  //            WHERE empid = ?
  //              AND lead_id = ?
  //              AND status = 'ACTIVE'`,
  //             [edited_by, lead_id],
  //             (err, batchResult) => {
  //               if (err) {
  //                 return connection.rollback(() => {
  //                   connection.release();
  //                   callback(err, null);
  //                 });
  //               }

  //               connection.commit((err) => {
  //                 if (err) {
  //                   return connection.rollback(() => {
  //                     connection.release();
  //                     callback(err, null);
  //                   });
  //                 }

  //                 connection.release();

  //                 callback(null, {
  //                   success: true,
  //                   batchUpdated: batchResult.affectedRows,
  //                 });
  //               });
  //             }
  //           );
  //         }
  //       );
  //     });
  //   });
  // },
  UpdateFetchStatusService: (lead_id, edited_by, callback) => {
    pool.query(
      `UPDATE leads
     SET
        work_status = 'NOT_STARTED' ,
        edited_by = ?
     WHERE lead_id = ?`,
      [edited_by, lead_id],
      (err, result) => {
        if (err) return callback(err, null);
        callback(null, result);
      },
    );
  },
  updateLeadFollowupDetail: (data, callback) => {
    pool.query(
      `INSERT INTO lead_followups
    (
      lead_id,
      status_id,
      call_outcome,
      remarks,
      next_followup_date,
      created_by
    )
    VALUES (?, ?, ?, ?, ?, ?)`,
      [
        data.lead_id,
        data.new_status_id,
        data.call_outcome,
        data.remarks,
        data.next_followup_date,
        data.created_by,
      ],
      (err, result) => {
        if (err) return callback(err, null);
        callback(null, result);
      },
    );
  },

  updateLeadStatusHistory: (data, callback) => {
    pool.query(
      `INSERT INTO lead_status_history
    (
      lead_id,
      old_status_id,
      new_status_id,
      remarks,
      status_change_reason,
      changed_by
    )
    VALUES (?, ?, ?, ?, ?, ?)`,
      [
        data.lead_id,
        data.old_status_id,
        data.new_status_id,
        data.remarks,
        data.status_change_reason,
        data.created_by,
      ],
      (err, result) => {
        if (err) return callback(err, null);
        callback(null, result);
      },
    );
  },

  getActiveBatch: (empid, statusId, callback) => {
    pool.query(
      `
      SELECT
        user_id,
        employee_id,
        name,
        mobile_number_1,
        mobile_number_2,
        email,
        role_id,
        company_id,
        is_admin,
        user_status,
        is_active
      FROM users_master
      WHERE user_id = ?
      LIMIT 1
    `,
      [empid],
      (err, userResults) => {
        if (err) return callback(err);

        if (!userResults.length) {
          return callback(null, []);
        }

        const user = userResults[0];

        // =====================================================
        // ADMIN
        // Show all employees
        // =====================================================
        let employeeCondition = "";
        let params = [];

        if (Number(user.is_admin) === 1) {
          employeeCondition = `
          u.is_active = 1
          AND u.is_admin = 0 AND l.status_id = ?
        `;
          params.push(statusId);
        } else {
          // =====================================================
          // NORMAL EMPLOYEE
          // Show only his own records
          // =====================================================
          employeeCondition = `
          u.user_id = ?
          AND u.is_active = 1 AND l.status_id = ?
        `;

          params.push(empid, statusId);
        }

        const sql = `
        SELECT

          /* =================================================
             EMPLOYEE DETAILS
             ================================================= */
          u.user_id AS employee_user_id,
          u.employee_id AS employee_code,
          u.name AS employee_name,
          u.mobile_number_1 AS employee_mobile,
          u.email AS employee_email,
          u.role_id,
          u.company_id,

          /* =================================================
             LEAD
             ================================================= */
          l.lead_id,
          l.status_id,
          ls.status_name,
          ls.requires_followup,
          ls.is_call_required,
          ls.is_policy_required,
          ls.is_followup_date_required,
          l.work_status,

          /* =================================================
             CUSTOMER
             ================================================= */
          c.customer_id,
          c.customer_name,
          c.mobile_number_1,
          c.mobile_number_2,
          c.email,
          c.address,
          c.city,
          c.district,
          c.state,
          c.is_previous_customer,

          /* =================================================
             VEHICLE
             ================================================= */
          v.vehicle_id,
          v.registration_number,
          v.model,
          v.vehicle_maker,
          v.engine_number,
          v.chassis_number,
          v.known_policy_expiry_date,
          v.registration_date,

          /* =================================================
             POLICY
             ================================================= */
          p.policy_id,
          p.policy_number,
          p.policy_type,
          p.start_date,
          p.expiry_date AS policy_expiry_date,
          p.policy_status,
          p.premium_amount,
          p.renewal_cycle,
          p.sale_date,
          p.paid_amount,
          p.discount_amount,
          p.insured_declared_value,

          /* =================================================
             LATEST FOLLOWUP
             ================================================= */
          lf.followup_id,
          lf.call_outcome,
          lf.remarks AS followup_remarks,
          lf.next_followup_date,
          lf.created_at AS followup_created_at,

             -- Insurance Company
          ic.insurance_company_id,
          ic.company_name AS insurance_company_name,
          ic.contact_number AS insurance_company_contact,
          ic.email AS insurance_company_email,

          -- Policy Source
          psm.source_id,
          psm.source_name,

          -- Customer Pay Type
          cpt.customer_pay_type_id,
          cpt.pay_type_name,
          cpt.description AS pay_type_description,

          -- Payment Method
          pmm.payment_method_id,
          pmm.payment_method_name,
          pmm.payment_type,
          pmm.description AS payment_method_description,

          -- Payment References
          p.cp_reference_no,
          p.pm_reference_no,

          -- Created By Employee
          pcu.user_id AS created_by_user_id,
          pcu.name AS created_by_name,
          pcu.employee_id,
          pcu.mobile_number_1 AS employee_mobile,
          pcu.email AS employee_email

        FROM users_master u

        INNER JOIN leads l
          ON l.assigned_to = u.user_id
          AND l.is_locked = 1

        INNER JOIN customers c
          ON c.customer_id = l.customer_id

        INNER JOIN vehicles v
          ON v.vehicle_id = l.vehicle_id

        INNER JOIN lead_status_master ls
          ON ls.status_id = l.status_id

        LEFT JOIN policies p
          ON p.vehicle_id = l.vehicle_id
          AND p.policy_status = 'ACTIVE'
          AND p.is_active = 1

        INNER JOIN insurance_companies ic
            ON ic.insurance_company_id = p.insurance_company_id

        LEFT JOIN policy_source_master psm
            ON psm.source_id = p.source_id

        LEFT JOIN customer_pay_type_master cpt
            ON cpt.customer_pay_type_id = p.customer_pay_type_id

        LEFT JOIN payment_method_master pmm
            ON pmm.payment_method_id = p.payment_method_id

        LEFT JOIN users_master pcu
            ON pcu.user_id = p.created_by

        LEFT JOIN (
          SELECT lf1.*
          FROM lead_followups lf1

          INNER JOIN (
            SELECT
              lead_id,
              MAX(followup_id) AS latest_followup_id
            FROM lead_followups
            GROUP BY lead_id
          ) latest
            ON latest.latest_followup_id = lf1.followup_id

        ) lf
          ON lf.lead_id = l.lead_id

        WHERE
          ${employeeCondition}

        ORDER BY
          u.name ASC,
          l.assigned_date DESC,
          l.created_at DESC
      `;

        pool.query(sql, params, (err, results) => {
          if (err) return callback(err);

          callback(null, results);
        });
      },
    );
  },

  // getEmployeeActiveBatchService: (empid, callback) => {
  //   pool.query(
  //     `
  //       SELECT
  //       l.lead_id,
  //       l.status_id,
  //       ls.status_name,
  //       ls.requires_followup,
  //       ls.is_call_required,
  //       ls.is_policy_required,
  //       ls.is_followup_date_required,
  //       l.work_status,

  //       c.customer_id,
  //       c.customer_name,
  //       c.mobile_number_1,
  //       c.mobile_number_2,
  //       c.email,
  //       c.address,
  //       c.city,
  //       c.district,
  //       c.state,
  //       c.is_previous_customer,

  //       v.vehicle_id,
  //       v.registration_number,
  //       v.model,
  //       v.vehicle_maker,
  //       v.engine_number,
  //       v.chassis_number,
  //       v.known_policy_expiry_date,
  //       v.registration_date,

  //     p.policy_id,
  //       p.policy_number,
  //       p.policy_type,
  //       p.start_date,
  //       p.expiry_date as policy_expiry_date,
  //       p.policy_status,
  //       p.premium_amount,
  //       p.renewal_cycle,
  //       p.sale_date,
  //       p.paid_amount,
  //       p.discount_amount,

  //       lf.followup_id,
  //       lf.call_outcome,
  //       lf.remarks AS followup_remarks,
  //       lf.next_followup_date,
  //       lf.created_at AS followup_created_at

  //   FROM leads l

  //   INNER JOIN customers c
  //       ON c.customer_id = l.customer_id

  //   INNER JOIN vehicles v
  //       ON v.vehicle_id = l.vehicle_id

  //   INNER JOIN lead_status_master ls
  //       ON ls.status_id = l.status_id

  //   LEFT JOIN policies p
  //       ON p.vehicle_id = l.vehicle_id
  //       AND p.policy_status = 'ACTIVE'
  //       AND p.is_active = 1

  //   LEFT JOIN (
  //       SELECT lf1.*
  //       FROM lead_followups lf1
  //       INNER JOIN (
  //           SELECT
  //               lead_id,
  //               MAX(followup_id) AS latest_followup_id
  //           FROM lead_followups
  //           GROUP BY lead_id
  //       ) latest
  //           ON latest.latest_followup_id = lf1.followup_id
  //   ) lf
  //       ON lf.lead_id = l.lead_id

  //   WHERE
  //       l.assigned_to = ?
  //       AND l.is_locked = 1

  //   ORDER BY
  //       l.assigned_date DESC,
  //       l.created_at DESC
  //   `,
  //     [empid],
  //     (err, results) => {
  //       if (err) return callback(err);
  //       callback(null, results);
  //     },
  //   );
  // },
  getEmployeeActiveBatchService: (empid, callback) => {
    // First check whether the requested user is admin
    pool.query(
      `
      SELECT
        user_id,
        employee_id,
        name,
        mobile_number_1,
        mobile_number_2,
        email,
        role_id,
        company_id,
        is_admin,
        user_status,
        is_active
      FROM users_master
      WHERE user_id = ?
      LIMIT 1
    `,
      [empid],
      (err, userResults) => {
        if (err) return callback(err);

        if (!userResults.length) {
          return callback(null, []);
        }

        const user = userResults[0];

        // =====================================================
        // ADMIN
        // Show all employees
        // =====================================================
        let employeeCondition = "";
        let params = [];

        if (Number(user.is_admin) === 1) {
          employeeCondition = `
          u.is_active = 1
          AND u.is_admin = 0
          AND (
      l.status_id != 6
      OR l.status_changed_at >= DATE_SUB(NOW(), INTERVAL 1 MONTH)
    )
        `;
        } else {
          // =====================================================
          // NORMAL EMPLOYEE
          // Show only his own records
          // =====================================================
          employeeCondition = `
          u.user_id = ?
          AND u.is_active = 1
          AND (
      l.status_id != 6
      OR l.status_changed_at >= DATE_SUB(NOW(), INTERVAL 1 MONTH)
    )
        `;

          params.push(empid);
        }

        const sql = `
        SELECT

          /* =================================================
             EMPLOYEE DETAILS
             ================================================= */
          u.user_id AS employee_user_id,
          u.employee_id AS employee_code,
          u.name AS employee_name,
          u.mobile_number_1 AS employee_mobile,
          u.email AS employee_email,
          u.role_id,
          u.company_id,

          /* =================================================
             LEAD
             ================================================= */
          l.lead_id,
          l.status_id,
          ls.status_name,
          ls.requires_followup,
          ls.is_call_required,
          ls.is_policy_required,
          ls.is_followup_date_required,
          l.work_status,

          /* =================================================
             CUSTOMER
             ================================================= */
          c.customer_id,
          c.customer_name,
          c.mobile_number_1,
          c.mobile_number_2,
          c.email,
          c.address,
          c.city,
          c.district,
          c.state,
          c.is_previous_customer,

          /* =================================================
             VEHICLE
             ================================================= */
          v.vehicle_id,
          v.registration_number,
          v.model,
          v.vehicle_maker,
          v.engine_number,
          v.chassis_number,
          v.known_policy_expiry_date,
          v.registration_date,
          v.vehicle_category,

          /* =================================================
             POLICY
             ================================================= */
          p.policy_id,
          p.policy_number,
          p.policy_type,
          p.start_date,
          p.expiry_date AS policy_expiry_date,
          p.policy_status,
          p.premium_amount,
          p.renewal_cycle,
          p.sale_date,
          p.paid_amount,
          p.discount_amount,
          p.insured_declared_value,

          /* =================================================
             LATEST FOLLOWUP
             ================================================= */
          lf.followup_id,
          lf.call_outcome,
          lf.remarks AS followup_remarks,
          lf.next_followup_date,
          lf.created_at AS followup_created_at

        FROM users_master u

        INNER JOIN leads l
          ON l.assigned_to = u.user_id
          AND l.is_locked = 1

        INNER JOIN customers c
          ON c.customer_id = l.customer_id

        INNER JOIN vehicles v
          ON v.vehicle_id = l.vehicle_id

        INNER JOIN lead_status_master ls
          ON ls.status_id = l.status_id

        LEFT JOIN policies p
          ON p.vehicle_id = l.vehicle_id
          AND p.policy_status = 'ACTIVE'
          AND p.is_active = 1

        LEFT JOIN (
          SELECT lf1.*
          FROM lead_followups lf1

          INNER JOIN (
            SELECT
              lead_id,
              MAX(followup_id) AS latest_followup_id
            FROM lead_followups
            GROUP BY lead_id
          ) latest
            ON latest.latest_followup_id = lf1.followup_id

        ) lf
          ON lf.lead_id = l.lead_id

        WHERE
          ${employeeCondition}

        ORDER BY
          u.name ASC,
          l.assigned_date DESC,
          l.created_at DESC
      `;

        pool.query(sql, params, (err, results) => {
          if (err) return callback(err);

          callback(null, results);
        });
      },
    );
  },
  updateEmployeeBatchStatus: (data, callback) => {
    pool.query(
      `UPDATE employee_active_batches
     SET status = 'COMPLETED'
     WHERE empid = ?
       AND lead_id = ?
       AND status = 'ACTIVE'`,
      [data.created_by, data.lead_id],
      (err, result) => {
        if (err) return callback(err);
        callback(null, result);
      },
    );
  },
  getLeadHistory: (leadid, callback) => {
    pool.query(
      `
    SELECT 
    history_id,
    lsh.lead_id,
    old_status_id,
    new_status_id,
    remarks,
    status_change_reason,
    changed_by,
    changed_at,
    olsm.status_name as old_status_name,
    nlsm.status_name as new_status_name
FROM
    lead_status_history lsh
        LEFT JOIN
    lead_status_master olsm ON olsm.status_id = lsh.old_status_id
        LEFT JOIN
    lead_status_master nlsm ON nlsm.status_id = lsh.new_status_id
WHERE
    lsh.lead_id = ?;
    `,
      [leadid],
      (err, results) => {
        if (err) return callback(err);
        callback(null, results);
      },
    );
  },
  getFollowUpDetail: (leadid, statusId, callback) => {
    pool.query(
      `
    SELECT 
    followup_id,
    lf.lead_id,
    lf.status_id,
    call_outcome,
    remarks,
    next_followup_date,
    lsm.status_name
    FROM
        lead_followups lf
    LEFT JOIN lead_status_master lsm on  lsm.status_id = lf.status_id
    WHERE
        lf.lead_id = ? AND lf.status_id = ?;
    `,
      [leadid, statusId],
      (err, results) => {
        if (err) return callback(err);
        callback(null, results);
      },
    );
  },
  updateLeadPolicy: (data, callback) => {
    const policy = data.policy;
    pool.query(
      `INSERT INTO policies
    (
      customer_id,
      vehicle_id,
      insurance_company_id,
      policy_number,
      policy_type,
      renewal_year,
      renewal_cycle,
      previous_policy_id,
      start_date,
      expiry_date,
      premium_amount,
      insured_declared_value,
      reminder_days,
      policy_status,
      remarks,
      is_active,
      created_by,
      paid_amount,
      discount_amount,
      sale_date,
      source_id,
      customer_pay_type_id,
      payment_method_id,
      cp_reference_no,
      pm_reference_no,
      lead_id
    )
    VALUES
    (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        data.customer_id,
        data.vehicle_id,

        policy.insurance_company_id,
        policy.policy_number,
        policy.policy_type || null,

        policy.renewal_year,
        policy.renewal_cycle,

        policy.previous_policy_id || null,

        policy.start_date,
        policy.expiry_date,

        policy.premium_amount,
        policy.insured_declared_value,

        policy.reminder_days || 30,

        "ACTIVE",

        policy.remarks || null,

        1,

        policy.created_by,
        policy.paid_amount,
        policy.discount_amount,
        policy.sale_date,
        policy.source_id,
        policy.customer_pay_type_id || null,
        policy.payment_method_id || null,
        policy.cp_reference_no,
        policy.pm_reference_no,

        data.lead_id,
      ],
      (err, result) => {
        if (err) return callback(err);

        callback(null, result);
      },
    );
  },
  getDashboardCount: (empid, callback) => {
    pool.query(
      `SELECT
    lsm.status_id,
    lsm.status_name,
    COUNT(l.lead_id) AS total_count
FROM lead_status_master lsm
LEFT JOIN leads l
    ON l.status_id = lsm.status_id
    AND l.assigned_to = ? AND work_status != 'PENDING'
GROUP BY
    lsm.status_id,
    lsm.status_name,
    lsm.display_order
ORDER BY
    lsm.display_order`,
      [empid],
      (err, result) => {
        if (err) return callback(err);

        callback(null, result);
      },
    );
  },

  getDashboardReminders: async (empid, callback) => {
    try {
      const summaryQuery = `
      SELECT
          SUM(CASE WHEN DATE(lf.next_followup_date) < CURDATE() THEN 1 ELSE 0 END) AS overdue,
          SUM(CASE WHEN DATE(lf.next_followup_date) = CURDATE() THEN 1 ELSE 0 END) AS today,
          SUM(CASE WHEN DATE(lf.next_followup_date) = DATE_ADD(CURDATE(), INTERVAL 1 DAY) THEN 1 ELSE 0 END) AS tomorrow,
          SUM(CASE
                  WHEN DATE(lf.next_followup_date)
                      BETWEEN DATE_ADD(CURDATE(), INTERVAL 2 DAY)
                          AND DATE_ADD(CURDATE(), INTERVAL 7 DAY)
                  THEN 1 ELSE 0
              END) AS next7days
      FROM lead_followups lf
      INNER JOIN (
          SELECT lead_id, MAX(followup_id) AS latest_followup
          FROM lead_followups
          GROUP BY lead_id
      ) latest
          ON latest.latest_followup = lf.followup_id
      INNER JOIN leads l
          ON l.lead_id = lf.lead_id
      INNER JOIN lead_status_master lsm
          ON lsm.status_id = l.status_id
      WHERE l.assigned_to = ?
        AND lsm.requires_followup = 1
         AND l.status_id != 6
    `;

      //   const followupQuery = `
      //   SELECT
      //     lf.followup_id,
      //     lf.lead_id,

      //     c.customer_name,
      //     c.mobile_number_1,
      //     c.mobile_number_2,
      //     c.address,
      //     c.city,

      //     v.registration_number,
      //     v.model,
      //     v.fuel_type,
      //     v.vehicle_category,
      //     lsm.status_id,

      //     lsm.status_name,
      //     lf.call_outcome,
      //     lf.remarks,
      //     lf.next_followup_date,

      //     TIME_FORMAT(lf.next_followup_date, '%h:%i %p') AS followup_time,

      //     CASE
      //       WHEN lsm.status_name='CALLBACK' THEN 'Callback'
      //       WHEN lsm.status_name='APPOINMENT' THEN 'Appointment'
      //       WHEN lsm.status_name='QUOTE' THEN 'Quote'
      //       WHEN lsm.status_name='SOLD' THEN 'Policy Sold'
      //       WHEN lsm.status_name='LOST' THEN 'Lost Lead'
      //       ELSE lsm.status_name
      //     END AS action,

      //     CASE
      //       WHEN DATE(lf.next_followup_date) < CURDATE() THEN 'overdue'
      //       WHEN DATE(lf.next_followup_date) = CURDATE() THEN 'today'
      //       WHEN DATE(lf.next_followup_date) = DATE_ADD(CURDATE(), INTERVAL 1 DAY) THEN 'tomorrow'
      //       ELSE 'upcoming'
      //     END AS bucket

      //   FROM lead_followups lf
      //   INNER JOIN leads l ON l.lead_id = lf.lead_id
      //   INNER JOIN customers c ON c.customer_id = l.customer_id
      //   INNER JOIN vehicles v ON v.vehicle_id = l.vehicle_id
      //   INNER JOIN lead_status_master lsm ON lsm.status_id = lf.status_id

      //   WHERE l.assigned_to = ?
      //   ORDER BY lf.next_followup_date ASC;
      // `;
      const followupQuery = `
SELECT
    lf.followup_id,
    lf.lead_id,

    c.customer_name,
    c.mobile_number_1,
    c.mobile_number_2,
    c.address,
    c.city,

    v.registration_number,
    v.model,
    v.fuel_type,
    v.vehicle_category,

    lsm.status_id,
    lsm.status_name,

    lf.call_outcome,
    lf.remarks,
    lf.next_followup_date,

    TIME_FORMAT(lf.next_followup_date, '%h:%i %p') AS followup_time,

    CASE
        WHEN lsm.status_name = 'CALLBACK' THEN 'Callback'
        WHEN lsm.status_name = 'APPOINTMENT' THEN 'Appointment'
        WHEN lsm.status_name = 'QUOTE' THEN 'Quote'
        WHEN lsm.status_name = 'SOLD' THEN 'Policy Sold'
        WHEN lsm.status_name = 'LOST' THEN 'Lost Lead'
        ELSE lsm.status_name
    END AS action,

    CASE
        WHEN DATE(lf.next_followup_date) < CURDATE() THEN 'overdue'
        WHEN DATE(lf.next_followup_date) = CURDATE() THEN 'today'
        WHEN DATE(lf.next_followup_date) = DATE_ADD(CURDATE(), INTERVAL 1 DAY) THEN 'tomorrow'
        ELSE 'upcoming'
    END AS bucket

FROM lead_followups lf

INNER JOIN (
    SELECT lead_id, MAX(followup_id) AS latest_followup_id
    FROM lead_followups
    GROUP BY lead_id
) latest
    ON latest.latest_followup_id = lf.followup_id

INNER JOIN leads l
    ON l.lead_id = lf.lead_id

INNER JOIN customers c
    ON c.customer_id = l.customer_id

INNER JOIN vehicles v
    ON v.vehicle_id = l.vehicle_id

INNER JOIN lead_status_master lsm
    ON lsm.status_id = l.status_id

WHERE l.assigned_to = ?
  AND lsm.requires_followup = 1
  AND l.status_id != 6

ORDER BY lf.next_followup_date ASC;
`;
      const [summary, rows] = await Promise.all([
        query(summaryQuery, [empid]),
        query(followupQuery, [empid]),
      ]);

      //  NO JS DATE LOGIC (ONLY BUCKET)
      const overdue = [];
      const today = [];
      const tomorrow = [];
      const upcoming = [];

      rows.forEach((row) => {
        switch (row.bucket) {
          case "overdue":
            overdue.push(row);
            break;
          case "today":
            today.push(row);
            break;
          case "tomorrow":
            tomorrow.push(row);
            break;
          default:
            upcoming.push(row);
        }
      });

      callback(null, {
        summary: summary[0],
        overdue,
        today,
        tomorrow,
        upcoming,
      });
    } catch (err) {
      callback(err);
    }
  },
  searchCRM: (search, callback) => {
    const sql = `
SELECT DISTINCT

    c.customer_id,
    c.customer_name,
    c.mobile_number_1,
    c.mobile_number_2,
    c.city,
            c.district,
            c.state,
    v.vehicle_id,
    v.registration_number,

    l.lead_id,
    l.work_status,


    ls.status_name

FROM customers c

LEFT JOIN vehicles v
ON c.customer_id = v.customer_id

LEFT JOIN leads l
ON l.customer_id = c.customer_id
AND l.vehicle_id = v.vehicle_id

LEFT JOIN lead_status_master ls
ON ls.status_id = l.status_id

WHERE

      c.customer_name LIKE CONCAT('%', ?, '%')

   OR c.mobile_number_1 LIKE CONCAT('%', ?, '%')

   OR c.mobile_number_2 LIKE CONCAT('%', ?, '%')

   OR v.registration_number LIKE CONCAT('%', ?, '%')

ORDER BY

CASE

WHEN v.registration_number = ? THEN 1
WHEN c.mobile_number_1 = ? THEN 2
WHEN c.mobile_number_2 = ? THEN 3
WHEN c.customer_name LIKE CONCAT(?, '%') THEN 4
ELSE 5

END,

c.customer_name

LIMIT 20;
`;

    pool.query(
      sql,
      [search, search, search, search, search, search, search, search],

      (err, result) => {
        if (err) return callback(err);
        callback(null, result);
      },
    );
  },

  getCustomerDetails: (customerId, callback) => {
    pool.getConnection((err, connection) => {
      if (err) return callback(err);

      getCustomer(connection, customerId, (err, customer) => {
        if (err) {
          connection.release();
          return callback(err);
        }

        getVehicles(connection, customerId, (err, vehicles) => {
          if (err) {
            connection.release();
            return callback(err);
          }

          getLeads(connection, customerId, (err, leads) => {
            if (err) {
              connection.release();
              return callback(err);
            }

            getFollowups(connection, customerId, (err, followups) => {
              if (err) {
                connection.release();
                return callback(err);
              }

              getStatusHistory(connection, customerId, (err, statusHistory) => {
                connection.release();

                if (err) {
                  return callback(err);
                }

                // Build JSON here
                const result = {
                  customer: customer[0] || null,
                  vehicles: vehicles || [],
                  leads: leads || [],
                  followups: followups || [],
                  statusHistory: statusHistory || [],
                };

                return callback(null, result);
              });
            });
          });
        });
      });
    });
  },

  getAdminDashboardCounts: (fromDate, toDate, callback) => {
    const params = [];
    let where = "";

    if (fromDate && toDate) {
      where = "WHERE DATE(l.created_at) BETWEEN ? AND ?";
      params.push(fromDate, toDate);
    }

    const sql = `
        SELECT
            COUNT(l.lead_id) AS totalUploaded,

            SUM(CASE
                WHEN l.is_locked = 1 THEN 1
                ELSE 0
            END) AS totalFetched,

            SUM(CASE
                WHEN l.work_status = 'PENDING' THEN 1
                ELSE 0
            END) AS totalPending,

            SUM(CASE
                WHEN l.work_status = 'IN_PROGRESS' THEN 1
                ELSE 0
            END) AS totalInProgress,

            SUM(CASE
                WHEN l.work_status = 'COMPLETED' THEN 1
                ELSE 0
            END) AS totalCompleted,

            SUM(CASE
                WHEN l.status_id = 1 THEN 1
                ELSE 0
            END) AS totalNew,

            SUM(CASE
                WHEN l.status_id = 2 THEN 1
                ELSE 0
            END) AS totalCallback,

            SUM(CASE
                WHEN l.status_id = 3 THEN 1
                ELSE 0
            END) AS totalQuote,

            SUM(CASE
                WHEN l.status_id = 4 THEN 1
                ELSE 0
            END) AS totalAppointment,

            SUM(CASE
                WHEN l.status_id = 5 THEN 1
                ELSE 0
            END) AS totalSold,

            SUM(CASE
                WHEN l.status_id = 6 THEN 1
                ELSE 0
            END) AS totalLost

        FROM leads l

        ${where};
    `;

    pool.query(sql, params, (err, result) => {
      if (err) return callback(err);
      callback(null, result[0]);
    });
  },

  getEmployyeeRecentAcivity: (callback) => {
    const sql = `
SELECT
    lsh.history_id,
    lsh.lead_id,
    lsm.status_name,
    lsh.remarks,
    lsh.status_change_reason,
    um.name,
    lsh.changed_at
FROM lead_status_history lsh

INNER JOIN lead_status_master lsm
    ON lsh.new_status_id = lsm.status_id

LEFT JOIN users_master um
    ON lsh.changed_by = um.user_id

INNER JOIN leads l
    ON lsh.lead_id = l.lead_id

ORDER BY lsh.changed_at DESC
LIMIT 10
`;

    pool.query(
      sql,
      [],

      (err, result) => {
        if (err) return callback(err);
        callback(null, result);
      },
    );
  },

  getAssignEmployeeDtl: (empid, callback) => {
    const sql = `
           SELECT
    l.lead_id,
    l.status_id,
    l.work_status,
    l.assigned_date,
    l.remarks,

    -- Customer Details
    c.customer_id,
    c.customer_name,
    c.mobile_number_1,
    c.mobile_number_2,
    c.email,
    c.address,
    c.city,
    c.district,
    c.state,
    c.pincode,
    c.is_previous_customer,

    -- Vehicle Details
    v.vehicle_id,
    v.registration_number,
    v.model,
    v.vehicle_maker,
    v.vehicle_class,
    v.vehicle_category,
    v.fuel_type,
    v.known_policy_expiry_date,
  
    -- Employee Details 
    um.user_id,
    um.employee_id,
    um.name AS employee_name,
    um.mobile_number_1 AS employee_mobile,

    -- Lead Status
    lsm.status_name

FROM leads l

INNER JOIN customers c
    ON c.customer_id = l.customer_id

LEFT JOIN vehicles v
    ON v.vehicle_id = l.vehicle_id

LEFT JOIN users_master um
    ON um.user_id = l.assigned_to

LEFT JOIN lead_status_master lsm
    ON l.status_id = lsm.status_id

WHERE
    l.is_assigned = 1
    AND l.assigned_to = ?
    AND (
        l.status_id NOT IN (5)
        OR (
            l.status_id = 6
            AND YEAR(l.status_changed_at) = YEAR(CURDATE())
            AND MONTH(l.status_changed_at) = MONTH(CURDATE())
        )
    )

ORDER BY
    l.assigned_date DESC,
    l.lead_id DESC`;
    pool.query(sql, [empid], (err, result) => {
      if (err) return callback(err);
      callback(null, result);
    });
  },

  getActiveEmployees: (callback) => {
    pool.query(
      `
    SELECT
        u.user_id,
        u.employee_id,
        u.name,
        r.role_name,
        MAX(eab.batch_no) AS current_batch,

        COUNT(
            CASE
                WHEN eab.status='ACTIVE'
                THEN eab.lead_id
            END
        ) AS pending_leads,

        MIN(eab.assigned_at) AS batch_assigned_at

    FROM employee_active_batches eab

    INNER JOIN users_master u
        ON u.user_id = eab.empid

    LEFT JOIN roles r
        ON r.role_id = u.role_id

    WHERE eab.status='ACTIVE' AND eab.is_active = 1

    GROUP BY
        u.user_id,
        u.employee_id,
        u.name,
        r.role_name

    ORDER BY batch_assigned_at ASC
    `,
      (err, result) => {
        if (err) return callback(err);

        callback(null, result);
      },
    );
  },

  getEmployeeBatchDetail: (empid, callback) => {
    pool.query(
      `
SELECT

u.user_id,
u.employee_id,
u.name,
r.role_name,

eab.batch_no,
eab.assigned_at,

l.lead_id,
l.work_status,
l.remarks,

c.customer_id,
c.customer_name,
c.mobile_number_1,
c.mobile_number_2,
c.city,
c.district,
c.state,

v.vehicle_id,
v.registration_number,
v.vehicle_maker,
v.model,
v.engine_number,
v.chassis_number

FROM employee_active_batches eab

INNER JOIN users_master u
ON u.user_id=eab.empid

LEFT JOIN roles r
ON r.role_id=u.role_id

INNER JOIN leads l
ON l.lead_id=eab.lead_id

INNER JOIN customers c
ON c.customer_id=l.customer_id

INNER JOIN vehicles v
ON v.vehicle_id=l.vehicle_id

WHERE
eab.empid=?
AND eab.status='ACTIVE' AND eab.is_active = 1

ORDER BY
eab.batch_no,
eab.assigned_at,
l.lead_id

`,
      [empid],
      (err, result) => {
        if (err) return callback(err);

        callback(null, result);
      },
    );
  },

  // updateReallocation: (data, callback) => {
  //   pool.getConnection((err, connection) => {
  //     if (err) return callback(err);
  //     connection.beginTransaction(async (err) => {
  //       if (err) {
  //         connection.release();
  //         return callback(err);
  //       }

  //       try {

  //         const {
  //           selectedEmployee,
  //           remarks,
  //           is_locked,
  //           work_status,
  //           leads,
  //           assigned_by
  //         } = data;

  //         for (const lead of leads) {

  //           // 1. Assignment History
  //           await connection.promise().query(
  //             `INSERT INTO lead_assignment_history
  //                       (
  //                           lead_id,
  //                           old_user_id,
  //                           new_user_id,
  //                           assigned_by,
  //                           remarks
  //                       )
  //                       VALUES (?,?,?,?,?)`,
  //             [
  //               lead.lead_id,
  //               lead.user_id,
  //               selectedEmployee,
  //               assigned_by,
  //               remarks
  //             ]
  //           );

  //           // 2. Update Lead
  //           await connection.promise().query(
  //             `UPDATE leads
  //                        SET
  //                           assigned_to = ?,
  //                           assigned_date = NOW(),
  //                           edited_by = ?,
  //                           is_assigned = 1,
  //                           is_locked = ?,
  //                           work_status = ?
  //                        WHERE lead_id = ?`,
  //             [
  //               selectedEmployee,
  //               assigned_by,
  //               is_locked,
  //               work_status,
  //               lead.lead_id
  //             ]
  //           );

  //           // 3. Deactivate old employee batch
  //           await connection.promise().query(
  //             `UPDATE employee_active_batches
  //                        SET is_active = 0
  //                        WHERE lead_id = ?
  //                          AND empid = ?
  //                          AND is_active = 1`,
  //             [
  //               lead.lead_id,
  //               lead.user_id
  //             ]
  //           );

  //           // 4. Allocate & Assign
  //           if (work_status === "IN_PROGRESS") {

  //             // Check existing active batch
  //             const [batchRows] = await connection.promise().query(
  //               `SELECT batch_no
  //                            FROM employee_active_batches
  //                            WHERE empid = ?
  //                              AND is_active = 1
  //                              AND status = 'ACTIVE'
  //                            LIMIT 1`,
  //               [selectedEmployee]
  //             );

  //             let batchNo;

  //             if (batchRows.length > 0) {

  //               batchNo = batchRows[0].batch_no;

  //             } else {

  //               const [nextBatch] = await connection.promise().query(
  //                 `SELECT COALESCE(MAX(batch_no),0)+1 AS batchNo
  //                                FROM employee_active_batches
  //                                WHERE empid = ?`,
  //                 [selectedEmployee]
  //               );

  //               batchNo = nextBatch[0].batchNo;
  //             }

  //             // Insert into new employee batch
  //             await connection.promise().query(
  //               `INSERT INTO employee_active_batches
  //                           (
  //                               empid,
  //                               lead_id,
  //                               batch_no,
  //                               status,
  //                               is_active
  //                           )
  //                           VALUES
  //                           (
  //                               ?, ?, ?, 'ACTIVE', 1
  //                           )`,
  //               [
  //                 selectedEmployee,
  //                 lead.lead_id,
  //                 batchNo
  //               ]
  //             );

  //           }

  //         }

  //         connection.commit((err) => {

  //           if (err) {
  //             return connection.rollback(() => {
  //               connection.release();
  //               callback(err);
  //             });
  //           }

  //           connection.release();

  //           return callback(null, {
  //             success: 1,
  //             message: "Lead(s) reallocated successfully."
  //           });

  //         });

  //       } catch (error) {

  //         connection.rollback(() => {
  //           connection.release();
  //           callback(error);
  //         });

  //       }

  //     });

  //   });

  // },

  releaseBatchLock: (data, callback) => {
    const { employee_id, batch_no, unlocked_by } = data;

    pool.getConnection((err, connection) => {
      if (err) return callback(err);
      connection.beginTransaction((err) => {
        if (err) {
          connection.release();
          return callback(err);
        }
        connection.query(
          `
                UPDATE system_controls
                SET
                    allow_next_batch = 1,
                    force_unlock = 1
                WHERE empid = ?
                `,
          [employee_id],
          (err) => {
            if (err) {
              return connection.rollback(() => {
                connection.release();
                callback(err);
              });
            }

            connection.query(
              `
                        INSERT INTO crm_batch_unlock_log
                        (
                            employee_id,
                            batch_no,
                            unlocked_by
                        )
                        VALUES (?,?,?)
                        `,
              [employee_id, batch_no, unlocked_by],
              (err, result) => {
                if (err) {
                  return connection.rollback(() => {
                    connection.release();
                    callback(err);
                  });
                }

                connection.commit((err) => {
                  if (err) {
                    return connection.rollback(() => {
                      connection.release();
                      callback(err);
                    });
                  }

                  connection.release();
                  callback(null, result);
                });
              },
            );
          },
        );
      });
    });
  },

  //   getTopEmployees: (callback) => {
  //     pool.query(
  //       `
  // SELECT
  //     ROW_NUMBER() OVER (
  //         ORDER BY achievement_percentage DESC
  //     ) AS rank_no,

  //     employee_id,
  //     employee_code,
  //     name,

  //     normal_target,
  //     renewal_target,
  //     total_calls,

  //     normal_sold,
  //     renewal_sold,
  //     total_sold,

  //     achievement_percentage

  // FROM (

  //     SELECT
  //         etm.employee_id,
  //         u.employee_id AS employee_code,
  //         u.name AS name,

  //         etm.normal_target,
  //         etm.renewal_target,

  //         (
  //             etm.normal_target +
  //             etm.renewal_target
  //         ) AS total_calls,

  //         /* =========================================
  //            NORMAL CUSTOMER CAPTURED
  //            ========================================= */
  //         COUNT(
  //             DISTINCT CASE
  //                 WHEN c.is_previous_customer = 0
  //                 THEN p.policy_id
  //             END
  //         ) AS normal_sold,

  //         /* =========================================
  //            PREVIOUS CUSTOMER / RENEWAL CAPTURED
  //            ========================================= */
  //         COUNT(
  //             DISTINCT CASE
  //                 WHEN c.is_previous_customer = 1
  //                 THEN p.policy_id
  //             END
  //         ) AS renewal_sold,

  //         /* =========================================
  //            TOTAL CAPTURED
  //            ========================================= */
  //         COUNT(
  //             DISTINCT p.policy_id
  //         ) AS total_sold,

  //         /* =========================================
  //            ACHIEVEMENT %
  //            ========================================= */
  //         COALESCE(
  //             ROUND(
  //                 (
  //                     COUNT(
  //                         DISTINCT p.policy_id
  //                     )
  //                     /
  //                     NULLIF(
  //                         (
  //                             etm.normal_target +
  //                             etm.renewal_target
  //                         ),
  //                         0
  //                     )
  //                 ) * 100,
  //                 2
  //             ),
  //             0
  //         ) AS achievement_percentage

  //     FROM employee_target_master etm

  //     /* =========================================
  //        EMPLOYEE
  //        ========================================= */
  //     JOIN users_master u
  //         ON u.user_id = etm.employee_id
  //         AND u.is_active = 1
  //         AND u.is_admin = 0

  //     /* =========================================
  //        LEADS

  //        LEFT JOIN means employee will still appear
  //        even when there is no captured lead.
  //        ========================================= */
  //     LEFT JOIN leads l
  //         ON l.assigned_to = etm.employee_id
  //         AND l.status_id = 5

  //     /* =========================================
  //        CUSTOMER
  //        ========================================= */
  //     LEFT JOIN customers c
  //         ON c.customer_id = l.customer_id

  //     /* =========================================
  //        POLICY

  //        LEFT JOIN means employee will still appear
  //        even when there is no policy.
  //        ========================================= */
  //     LEFT JOIN policies p
  //         ON p.customer_id = c.customer_id
  //         AND p.is_active = 1

  //         /* =====================================
  //            CURRENT MONTH CAPTURE

  //            sale_date exists -> sale_date
  //            sale_date NULL   -> created_at
  //            ===================================== */
  //         AND YEAR(
  //             COALESCE(
  //                 p.sale_date,
  //                 DATE(p.created_at)
  //             )
  //         ) = YEAR(CURDATE())

  //         AND MONTH(
  //             COALESCE(
  //                 p.sale_date,
  //                 DATE(p.created_at)
  //             )
  //         ) = MONTH(CURDATE())

  //     /* =========================================
  //        CURRENT MONTH TARGET
  //        ========================================= */
  //     WHERE
  //         etm.is_active = 1

  //         AND YEAR(etm.target_date) = YEAR(CURDATE())

  //         AND MONTH(etm.target_date) = MONTH(CURDATE())

  //     GROUP BY
  //         etm.employee_id,
  //         u.employee_id,
  //         u.name,
  //         etm.normal_target,
  //         etm.renewal_target

  // ) AS capture_performance

  // ORDER BY
  //     achievement_percentage DESC

  // LIMIT 5
  // `,
  //       [],
  //       (err, result) => {
  //         if (err) return callback(err);

  //         callback(null, result);
  //       },
  //     );
  //   },
  getTopEmployees: (callback) => {
    pool.query(
      `
    SELECT
        ROW_NUMBER() OVER (
            ORDER BY achievement_percentage DESC
        ) AS rank_no,

        employee_id,
        employee_code,
        name,

        normal_target,
        renewal_target,
        total_calls,

        normal_sold,
        renewal_sold,
        total_sold,

        achievement_percentage

    FROM (

        SELECT
            etm.employee_id,

            u.employee_id AS employee_code,
            u.name AS name,

            etm.normal_target,
            etm.renewal_target,

            (
                etm.normal_target +
                etm.renewal_target
            ) AS total_calls,

            /* =========================================
               NORMAL CUSTOMER CAPTURED
               ========================================= */
            COUNT(
                DISTINCT CASE
                    WHEN p.previous_policy_id IS NULL
                    THEN p.policy_id
                END
            ) AS normal_sold,

            /* =========================================
               RENEWAL / PREVIOUS CUSTOMER CAPTURED
               ========================================= */
            COUNT(
                DISTINCT CASE
                    WHEN p.previous_policy_id IS NOT NULL
                    THEN p.policy_id
                END
            ) AS renewal_sold,

            /* =========================================
               TOTAL CAPTURED
               ========================================= */
            COUNT(
                DISTINCT p.policy_id
            ) AS total_sold,

            /* =========================================
               ACHIEVEMENT %
               ========================================= */
            COALESCE(
                ROUND(
                    (
                        COUNT(
                            DISTINCT p.policy_id
                        )
                        /
                        NULLIF(
                            (
                                etm.normal_target +
                                etm.renewal_target
                            ),
                            0
                        )
                    ) * 100,
                    2
                ),
                0
            ) AS achievement_percentage

        FROM employee_target_master etm

        /* =========================================
           EMPLOYEE
           ========================================= */
        JOIN users_master u
            ON u.user_id = etm.employee_id
            AND u.is_active = 1
            AND u.is_admin = 0

        /* =========================================
           POLICY

           Policy capture belongs to the user who
           created the policy.
           ========================================= */
        LEFT JOIN policies p
            ON p.created_by = etm.employee_id
            AND p.is_active = 1

            /* =====================================
               CURRENT MONTH CAPTURE
               ===================================== */
            AND YEAR(
                COALESCE(
                    p.sale_date,
                    DATE(p.created_at)
                )
            ) = YEAR(CURDATE())

            AND MONTH(
                COALESCE(
                    p.sale_date,
                    DATE(p.created_at)
                )
            ) = MONTH(CURDATE())

        /* =========================================
           CURRENT MONTH TARGET
           ========================================= */
        WHERE
            etm.is_active = 1

            AND YEAR(etm.target_date) = YEAR(CURDATE())

            AND MONTH(etm.target_date) = MONTH(CURDATE())

        GROUP BY
            etm.employee_id,
            u.employee_id,
            u.name,
            etm.normal_target,
            etm.renewal_target

    ) AS capture_performance

    ORDER BY
        achievement_percentage DESC

    LIMIT 5
    `,
      [],
      (err, result) => {
        if (err) return callback(err);

        callback(null, result);
      },
    );
  },
  getEmployeeActivity: (empId, callback) => {
    const sql = `
SELECT
    lsh.history_id,
    lsh.lead_id,
    lsm.status_name,
    lsh.remarks,
    lsh.status_change_reason,
    um.name,
    lsh.changed_at
FROM lead_status_history lsh

INNER JOIN lead_status_master lsm
    ON lsh.new_status_id = lsm.status_id

LEFT JOIN users_master um
    ON lsh.changed_by = um.user_id

INNER JOIN leads l
    ON lsh.lead_id = l.lead_id
WHERE lsh.changed_by = ?
ORDER BY lsh.changed_at DESC
LIMIT 10;
`;

    pool.query(
      sql,
      [empId],

      (err, result) => {
        if (err) return callback(err);
        callback(null, result);
      },
    );
  },

  getEmployeeWeeklyActivity: (empId, callback) => {
    const sql = `
SELECT
    WEEKDAY(l.created_at) AS day,
    lsm.status_name,
    COUNT(*) AS total
FROM leads l
JOIN lead_status_master lsm
    ON l.status_id = lsm.status_id
WHERE l.assigned_to = 2
  AND YEARWEEK(l.created_at, 1) = YEARWEEK(CURDATE(), 1)
GROUP BY
    WEEKDAY(l.created_at),
    lsm.status_name
ORDER BY
    day,
    lsm.display_order
`;

    pool.query(
      sql,
      [empId],

      (err, result) => {
        if (err) return callback(err);
        callback(null, result);
      },
    );
  },

  updateReallocation: (data, callback) => {
    pool.getConnection((err, connection) => {
      if (err) return callback(err);

      connection.beginTransaction(async (err) => {
        if (err) {
          connection.release();
          return callback(err);
        }

        try {
          const {
            selectedEmployee,
            remarks,
            is_locked,
            work_status,
            leads,
            assigned_by,
          } = data;

          // ----------------------------------------------------
          // Create ONE new batch for the new employee
          // ----------------------------------------------------

          const [nextBatch] = await connection.promise().query(
            `
          SELECT COALESCE(MAX(batch_no),0)+1 AS batchNo
          FROM employee_active_batches
          WHERE empid = ?
          `,
            [selectedEmployee],
          );

          const batchNo = nextBatch[0].batchNo;

          // ----------------------------------------------------
          // Process every lead
          // ----------------------------------------------------

          for (const lead of leads) {
            // 1. Assignment History
            await connection.promise().query(
              `
            INSERT INTO lead_assignment_history
            (
              lead_id,
              old_user_id,
              new_user_id,
              assigned_by,
              remarks
            )
            VALUES (?,?,?,?,?)
            `,
              [
                lead.lead_id,
                lead.user_id,
                selectedEmployee,
                assigned_by,
                remarks,
              ],
            );

            // 2. Update Lead
            await connection.promise().query(
              `
            UPDATE leads
            SET
              assigned_to = ?,
              assigned_date = NOW(),
              edited_by = ?,
              is_assigned = 1,
              is_locked = ?,
              status_id = 1,
              work_status = ?
            WHERE lead_id = ?
            `,
              [
                selectedEmployee,
                assigned_by,
                is_locked,
                work_status,
                lead.lead_id,
              ],
            );

            // 3. Close previous employee batch
            await connection.promise().query(
              `
            UPDATE employee_active_batches
            SET
              is_active = 0,
              status = 'REALLOCATED'
            WHERE
              lead_id = ?
              AND empid = ?
              AND is_active = 1
            `,
              [lead.lead_id, lead.user_id],
            );

            // 4. Create NEW batch entry for new employee
            await connection.promise().query(
              `
            INSERT INTO employee_active_batches
            (
              empid,
              lead_id,
              batch_no,
              status,
              batch_source,
              is_active
            )
            VALUES
            (
              ?, ?, ?, 'ACTIVE','REALLOCATION', 1
            )
            `,
              [selectedEmployee, lead.lead_id, batchNo],
            );
          }

          connection.commit((err) => {
            if (err) {
              return connection.rollback(() => {
                connection.release();
                callback(err);
              });
            }

            connection.release();

            callback(null, {
              success: 1,
              message: "Lead(s) reallocated successfully.",
            });
          });
        } catch (error) {
          connection.rollback(() => {
            connection.release();
            callback(error);
          });
        }
      });
    });
  },

  getCustomerPolicyDetail: (customerid, callback) => {
    const sql = `
        SELECT
            -- Customer
            c.customer_id,
            c.customer_name,
            c.mobile_number_1,
            c.mobile_number_2,
            c.email as customeremail,
            c.address,
            c.city,
            c.district,
            c.state,
            c.pincode,
            c.is_previous_customer,

            -- Vehicle
            v.vehicle_id,
            v.registration_number,
            v.model,
            v.vehicle_maker,
            v.vehicle_class,
            v.vehicle_category,
            v.fuel_type,
            v.engine_number,
            v.chassis_number,
            v.registration_date,

            -- Policy
            p.policy_id,
            p.policy_number,
            p.policy_type,
            p.renewal_year,
            p.renewal_cycle,
            p.start_date,
            p.expiry_date,
            p.premium_amount,
            p.insured_declared_value,
            p.policy_status,
            p.remarks,

            -- Insurance Company
            ic.insurance_company_id,
            ic.company_name,
            ic.contact_number,
            ic.email,

            -- Employee
            u.user_id AS employee_id,
            u.name AS sold_by

        FROM customers c

        INNER JOIN policies p
            ON p.customer_id = c.customer_id

        INNER JOIN vehicles v
            ON v.vehicle_id = p.vehicle_id

        INNER JOIN insurance_companies ic
            ON ic.insurance_company_id = p.insurance_company_id

        LEFT JOIN leads l
            ON l.lead_id = p.lead_id

        LEFT JOIN users_master u
            ON u.user_id = l.assigned_to

        WHERE c.customer_id = ?

        ORDER BY p.expiry_date DESC
`;
    pool.query(sql, [customerid], (err, result) => {
      if (err) return callback(err);
      callback(null, result);
    });
  },

  getCallsLeftCount: (empid, callback) => {
    const sql = `
      SELECT COUNT(*) AS calls_left 
      FROM leads 
      WHERE is_locked = 0 
        AND work_status = 'PENDING' 
        AND assigned_to = ?
    `;
    pool.query(sql, [empid], (err, result) => {
      if (err) return callback(err);
      callback(null, result?.[0]?.calls_left || 0);
    });
  },
  multiReallocation: (data, callback) => {
    pool.getConnection((err, connection) => {
      if (err) return callback(err);

      connection.beginTransaction(async (err) => {
        if (err) {
          connection.release();
          return callback(err);
        }

        try {
          const {
            selectedEmployees,
            remarks,
            is_locked,
            work_status,
            leads,
            assigned_by,
          } = data;

          if (
            !selectedEmployees ||
            !Array.isArray(selectedEmployees) ||
            selectedEmployees.length === 0
          ) {
            throw new Error("No Employees Selected");
          }

          if (!leads || leads.length === 0) {
            throw new Error("No Leads Selected");
          }

          // ------------------------------------------
          // Generate Batch Number For Every Employee
          // ------------------------------------------

          const batchMap = {};

          for (const empId of selectedEmployees) {
            const [batchResult] = await connection.promise().query(
              `
            SELECT COALESCE(MAX(batch_no),0)+1 AS batchNo
            FROM employee_active_batches
            WHERE empid = ?
            `,
              [empId],
            );

            batchMap[empId] = batchResult[0].batchNo;
          }

          // ------------------------------------------
          // Round Robin Allocation
          // ------------------------------------------

          for (let i = 0; i < leads.length; i++) {
            const lead = leads[i];

            // Pick Employee (Round Robin)
            const employeeId = selectedEmployees[i % selectedEmployees.length];

            const batchNo = batchMap[employeeId];

            // ------------------------------------------
            // Assignment History
            // ------------------------------------------

            await connection.promise().query(
              `
            INSERT INTO lead_assignment_history
            (
                lead_id,
                old_user_id,
                new_user_id,
                assigned_by,
                remarks
            )
            VALUES
            (
                ?,?,?,?,?
            )
            `,
              [lead.lead_id, lead.user_id, employeeId, assigned_by, remarks],
            );

            // ------------------------------------------
            // Update Lead
            // ------------------------------------------

            await connection.promise().query(
              `
            UPDATE leads
            SET
                assigned_to = ?,
                assigned_date = NOW(),
                edited_by = ?,
                is_assigned = 1,
                is_locked = ?,
                status_id = 1,
                work_status = ?
            WHERE lead_id = ?
            `,
              [employeeId, assigned_by, is_locked, work_status, lead.lead_id],
            );

            // ------------------------------------------
            // Close Previous Batch
            // ------------------------------------------

            await connection.promise().query(
              `
            UPDATE employee_active_batches
            SET
                is_active = 0,
                status = 'REALLOCATED'
            WHERE
                lead_id = ?
                AND empid = ?
                AND is_active = 1
            `,
              [lead.lead_id, lead.user_id],
            );

            // ------------------------------------------
            // Create New Batch Entry
            // ------------------------------------------

            await connection.promise().query(
              `
            INSERT INTO employee_active_batches
            (
                empid,
                lead_id,
                batch_no,
                status,
                batch_source,
                is_active
            )
            VALUES
            (
                ?, ?, ?, 'ACTIVE', 'REALLOCATION', 1
            )
            `,
              [employeeId, lead.lead_id, batchNo],
            );
          }
          // ------------------------------------------
          // Commit Transaction
          // ------------------------------------------

          connection.commit((err) => {
            if (err) {
              return connection.rollback(() => {
                connection.release();
                callback(err);
              });
            }

            connection.release();

            callback(null, {
              success: 1,
              message: `${leads.length} Lead(s) 
            allocated successfully
             among ${selectedEmployees.length} employee(s).`,
            });
          });
        } catch (error) {
          connection.rollback(() => {
            connection.release();
            callback(error);
          });
        }
      });
    });
  },
  updateRegistrationDate: (
    vehicle_id,
    edited_by,
    registration_date,
    callback,
  ) => {
    pool.query(
      `UPDATE vehicles
     SET
        registration_date = ?,
        edited_by = ?
     WHERE vehicle_id = ?`,
      [registration_date, edited_by, vehicle_id],
      (err, result) => {
        if (err) return callback(err, null);
        callback(null, result);
      },
    );
  },
  getEmployyeCaptuerCount: (empId, callback) => {
    pool.query(
      `SELECT COUNT(*) AS capture_count
      FROM policies p
      WHERE p.created_by = ?
        AND p.policy_status = "ACTIVE"
        AND p.sale_date IS NOT NULL
        AND MONTH(p.sale_date) = MONTH(CURDATE())
        AND YEAR(p.sale_date) = YEAR(CURDATE())`,
      [empId],
      (err, result) => {
        if (err) return callback(err, null);
        callback(null, result);
      },
    );
  },
  getPolicyDetails: (customerId, policyId, callback) => {
    pool.query(
      `
SELECT
    p.*,

    -- Customer
    c.customer_name,
    c.mobile_number_1,
    c.mobile_number_2,
    c.email,
    c.address,
    c.city,
    c.district,
    c.state,
    c.pincode,

    -- Vehicle
    v.registration_number,
    v.model,
    v.engine_number,
    v.chassis_number,
    v.rto,
    v.registration_date,
    v.vehicle_maker,
    v.vehicle_class,
    v.vehicle_category,
    v.fuel_type,
    v.seat_capacity,

    -- Insurance Company
    ic.company_name,

    -- Customer Pay Type
    cpt.pay_type_name,

    -- Payment Method
    pmm.payment_method_name,
    pmm.payment_type,

    -- Lead
    l.assigned_to,
    l.status_id,

    -- Source
    s.source_name

FROM policies p

INNER JOIN customers c
    ON c.customer_id = p.customer_id

INNER JOIN vehicles v
    ON v.vehicle_id = p.vehicle_id

LEFT JOIN insurance_companies ic
    ON ic.insurance_company_id = p.insurance_company_id

LEFT JOIN customer_pay_type_master cpt
    ON cpt.customer_pay_type_id = p.customer_pay_type_id

LEFT JOIN payment_method_master pmm
    ON pmm.payment_method_id = p.payment_method_id

LEFT JOIN leads l
    ON l.lead_id = p.lead_id

LEFT JOIN policy_source_master s
    ON s.source_id = p.source_id

WHERE p.policy_id = ?
AND p.customer_id = ?`,
      [policyId, customerId],
      (err, result) => {
        if (err) return callback(err, null);
        callback(null, result);
      },
    );
  },
  updateTransferDetails: (data, callback) => {
    pool.getConnection((connectionError, connection) => {
      if (connectionError) {
        return callback(connectionError);
      }

      connection.beginTransaction((transactionError) => {
        if (transactionError) {
          connection.release();
          return callback(transactionError);
        }

        const {
          lead_id,
          customer_id,
          vehicle_id,
          new_status_id,
          new_user_id,
          requires_followup,
          call_outcome,
          remarks,
          next_followup_date,
          status_change_reason,
          created_by,
          policyrequierd,
          policy,
        } = data;

        // --------------------------------------------------
        // STEP 1
        // Get current lead details
        // --------------------------------------------------
        const leadQuery = `
                SELECT
                    lead_id,
                    customer_id,
                    vehicle_id,
                    status_id,
                    assigned_to
                FROM leads
                WHERE lead_id = ?
                FOR UPDATE
            `;

        connection.query(leadQuery, [lead_id], (leadError, leadRows) => {
          if (leadError) {
            return connection.rollback(() => {
              connection.release();
              callback(leadError);
            });
          }

          if (!leadRows.length) {
            return connection.rollback(() => {
              connection.release();
              callback(new Error("Lead not found"));
            });
          }

          const lead = leadRows[0];

          const old_status_id = lead.status_id;

          // Use database values instead of trusting
          // customer_id / vehicle_id from frontend
          const final_customer_id = lead.customer_id || customer_id;

          const final_vehicle_id = lead.vehicle_id || vehicle_id;

          // --------------------------------------------------
          // STEP 2
          // Update lead status + assignment
          // --------------------------------------------------
          const updateLeadQuery = `
                        UPDATE leads
                        SET
                            customer_id = ?,
                            vehicle_id = ?,
                            status_id = ?,
                            assigned_to = ?,
                            remarks = ?,
                            is_locked = 1,
                            work_status = 'COMPLETED',
                            edited_by = ?,
                            status_changed_at = NOW()
                        WHERE lead_id = ?
                    `;

          connection.query(
            updateLeadQuery,
            [
              final_customer_id,
              final_vehicle_id,
              new_status_id,
              new_user_id,
              remarks || null,
              created_by,
              lead_id,
            ],
            (updateLeadError) => {
              if (updateLeadError) {
                return connection.rollback(() => {
                  connection.release();
                  callback(updateLeadError);
                });
              }

              // --------------------------------------------------
              // STEP 3
              // Insert follow-up if required
              // --------------------------------------------------
              const insertFollowUp = () => {
                if (Number(requires_followup) !== 1) {
                  return insertPolicy();
                }

                const followUpQuery = `
                                    INSERT INTO lead_followups (
                                        lead_id,
                                        status_id,
                                        call_outcome,
                                        remarks,
                                        next_followup_date,
                                        created_by
                                    )
                                    VALUES (?, ?, ?, ?, ?, ?)
                                `;

                connection.query(
                  followUpQuery,
                  [
                    lead_id,
                    new_status_id,
                    call_outcome || null,
                    remarks || null,
                    next_followup_date || null,
                    created_by,
                  ],
                  (followUpError) => {
                    if (followUpError) {
                      return connection.rollback(() => {
                        connection.release();
                        callback(followUpError);
                      });
                    }

                    insertPolicy();
                  },
                );
              };

              // --------------------------------------------------
              // STEP 4
              // Insert policy if required
              // --------------------------------------------------
              const insertPolicy = () => {
                if (Number(policyrequierd) !== 1) {
                  return insertHistory();
                }

                if (!policy) {
                  return connection.rollback(() => {
                    connection.release();
                    callback(new Error("Policy details are required"));
                  });
                }

                const policyQuery = `
                                    INSERT INTO policies (
                                        customer_id,
                                        vehicle_id,
                                        insurance_company_id,
                                        policy_number,
                                        policy_type,
                                        renewal_year,
                                        renewal_cycle,
                                        previous_policy_id,
                                        start_date,
                                        expiry_date,
                                        premium_amount,
                                        insured_declared_value,
                                        reminder_days,
                                        policy_status,
                                        remarks,
                                        is_active,
                                        created_by,
                                        paid_amount,
                                        discount_amount,
                                        sale_date,
                                        source_id,
                                        customer_pay_type_id,
                                        payment_method_id,
                                        cp_reference_no,
                                        pm_reference_no,
                                        lead_id
                                    )
                                    VALUES (
                                        ?,
                                        ?,
                                        ?,
                                        ?,
                                        ?,
                                        ?,
                                        ?,
                                        ?,
                                        ?,
                                        ?,
                                        ?,
                                        ?,
                                        ?,
                                        'ACTIVE',
                                        ?,
                                        1,
                                        ?,
                                        ?,
                                        ?,
                                        ?,
                                        ?,
                                        ?,
                                        ?,
                                        ?,
                                        ?,
                                        ?
                                    )
                                `;

                connection.query(
                  policyQuery,
                  [
                    final_customer_id,
                    final_vehicle_id,
                    policy.insurance_company_id || null,
                    policy.policy_number || null,

                    // Keep this null if you don't
                    // currently send policy_type
                    policy.policy_type || null,

                    policy.renewal_year || null,
                    policy.renewal_cycle || null,

                    // Previous policy
                    policy.previous_policy_id || null,

                    policy.start_date || null,
                    policy.expiry_date || null,
                    policy.premium_amount || null,
                    policy.insured_declared_value || null,
                    policy.reminder_days || null,

                    policy.remarks || null,
                    policy.created_by || created_by,

                    policy.paid_amount || null,
                    policy.discount_amount || null,
                    policy.sale_date || null,
                    policy.source_id || null,

                    policy.customer_pay_type_id || null,
                    policy.payment_method_id || null,
                    policy.cp_reference_no || null,
                    policy.pm_reference_no || null,

                    lead_id,
                  ],
                  (policyError, policyResult) => {
                    if (policyError) {
                      return connection.rollback(() => {
                        connection.release();
                        callback(policyError);
                      });
                    }

                    insertHistory(policyResult.insertId);
                  },
                );
              };

              // --------------------------------------------------
              // STEP 5
              // Insert status history
              // --------------------------------------------------
              const insertHistory = (policy_id = null) => {
                const historyQuery = `
                                    INSERT INTO lead_status_history (
                                        lead_id,
                                        old_status_id,
                                        new_status_id,
                                        remarks,
                                        status_change_reason,
                                        changed_by
                                    )
                                    VALUES (?, ?, ?, ?, ?, ?)
                                `;

                connection.query(
                  historyQuery,
                  [
                    lead_id,
                    old_status_id,
                    new_status_id,
                    remarks || null,
                    status_change_reason || "Status Updated",
                    created_by,
                  ],
                  (historyError) => {
                    if (historyError) {
                      return connection.rollback(() => {
                        connection.release();
                        callback(historyError);
                      });
                    }

                    // --------------------------------------------------
                    // STEP 6
                    // Commit everything
                    // --------------------------------------------------
                    connection.commit((commitError) => {
                      if (commitError) {
                        return connection.rollback(() => {
                          connection.release();
                          callback(commitError);
                        });
                      }

                      connection.release();

                      callback(null, {
                        lead_id,
                        old_status_id,
                        new_status_id,
                        assigned_to: new_user_id,
                        policy_id,
                      });
                    });
                  },
                );
              };

              // Start follow-up -> policy -> history
              insertFollowUp();
            },
          );
        });
      });
    });
  },


  updateCustomerMobileNumber: (data, callback) => {

    const column = data.field === 'mobile1'
      ? 'mobile_number_1'
      : 'mobile_number_2';

    const query = `
        UPDATE customers
        SET ${column} = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE customer_id = ?
    `;

    pool.query(
      query,
      [data.mobile_number, data.customer_id],
      (err, result) => {
        if (err) {
          return callback(err, null);
        }

        if (result.affectedRows === 0) {
          return callback(
            new Error('Customer not found'),
            null
          );
        }

        callback(null, result);
      }
    );
  },

  switchCustomerMobileNumbers: (data, callback) => {
    const query = `
        UPDATE customers
        SET
            mobile_number_1 = mobile_number_2,
            mobile_number_2 = mobile_number_1,
            updated_at = CURRENT_TIMESTAMP
        WHERE customer_id = ?
    `;

    pool.query(
      query,
      [data?.customer_id],
      (err, result) => {

        if (err) {
          return callback(err, null);
        }

        if (result.affectedRows === 0) {
          return callback(
            new Error('Customer not found'),
            null
          );
        }

        callback(null, result);
      }
    );
  },

};
